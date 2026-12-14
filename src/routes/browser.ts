import type { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { ScrapeError } from '../guard/errors.js';
import { callerOf } from '../keys/auth.js';
import { browserActionsSchema } from '../render/actions.js';
import { renderWithBrowser } from '../render/browserEngine.js';
import {
  BrowserProfileStore,
  summarizeProfile,
  type BrowserEngineName,
} from '../render/profiles.js';
import type { ConcurrencyGate } from '../security/inbound.js';
import { logEvent } from '../security/log.js';
import type { TierLimits } from '../security/tiers.js';
import {
  describeIssues,
  methodNotAllowed,
  rateLimitOrReply,
  requestIdOf,
  sendError,
  sendTooMany,
  sourceKey,
  type Limiter,
} from './shared.js';

// The browser-depth endpoints: one capture call that renders a page
// and returns the artifacts a scrape does not (full-page screenshot,
// page PDF, MHTML, console messages, network record, downloads), and
// the persistent browser profiles a capture can run inside. Profiles
// are scoped to the calling key; their state is encrypted at rest
// and is never served back. A capture runs under the same inbound
// limits as a scrape: rate limit, concurrency gate and browser tier.

const engineField = z.enum(['chromium', 'firefox', 'webkit']);

const captureRequest = z
  .object({
    url: z
      .string()
      .min(1, 'The url field is empty. Send a full web address.')
      .max(4096, 'The url is longer than 4096 characters. Send a shorter address.'),
    engine: engineField.optional(),
    actions: browserActionsSchema.optional(),
    includeScreenshot: z.boolean().optional(),
    fullPageScreenshot: z.boolean().optional(),
    capturePdf: z.boolean().optional(),
    captureMhtml: z.boolean().optional(),
    captureConsole: z.boolean().optional(),
    captureNetwork: z.boolean().optional(),
    captureDownloads: z
      .object({
        maxBytes: z
          .number()
          .int('captureDownloads.maxBytes must be a whole number.')
          .min(1, 'captureDownloads.maxBytes must be at least 1.')
          .max(100 * 1024 * 1024, 'captureDownloads.maxBytes can be at most 104857600.')
          .optional(),
        allowedTypes: z
          .array(
            z
              .string()
              .min(1, 'An allowed download type is empty. Send an extension like pdf.')
              .max(16, 'An allowed download type is longer than 16 characters.')
              .regex(/^[A-Za-z0-9]+$/, 'An allowed download type is an extension like pdf, without a dot.'),
          )
          .max(30, 'At most 30 allowed download types are accepted.')
          .optional(),
      })
      .strict()
      .optional(),
    profileId: z.string().min(1).max(64).optional(),
    includeHtml: z.boolean().optional(),
  })
  .strict();

const profileCreateRequest = z
  .object({
    name: z
      .string()
      .min(1, 'The name field is empty. Name the profile, for example "shop-login".')
      .max(80, 'A profile name can be at most 80 characters. Shorten it.'),
    engine: engineField.optional(),
  })
  .strict();

export interface BrowserRoutesDeps {
  config: AppConfig;
  profiles: BrowserProfileStore;
  limiter: Limiter;
  gate: ConcurrencyGate;
  tiers: TierLimits;
}

function profileNotFound(response: Response): void {
  sendError(
    response,
    404,
    'PROFILE_NOT_FOUND',
    'No browser profile with that ID exists for this caller. Profile IDs are returned when a profile is created.',
  );
}

export function registerBrowserRoutes(app: Express, deps: BrowserRoutesDeps): void {
  const { config, profiles, limiter, gate, tiers } = deps;

  app.post('/api/browser/capture', async (request: Request, response: Response, next: NextFunction) => {
    const requestId = requestIdOf(response);
    if (!rateLimitOrReply(limiter, request, response)) return;
    const source = sourceKey(request);
    if (tiers.browser.exceeded(source)) {
      logEvent('warn', 'tier_browser_limited', { requestId, path: request.path, source });
      sendTooMany(
        response,
        tiers.browser.retryAfterSeconds(source),
        'This address has used its allowance of browser renders for the moment. Wait for the time in the Retry-After header and try again.',
      );
      return;
    }
    if (!(await gate.acquire(request.signal))) {
      response
        .status(429)
        .setHeader('Retry-After', '5')
        .json({
          error: {
            code: 'TOO_MANY_CONCURRENT',
            message: 'The server is busy with other work. Try again in a few seconds.',
            requestId,
          },
        });
      return;
    }
    try {
      const parsed = captureRequest.safeParse(request.body);
      if (!parsed.success) {
        throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
      }
      const body = parsed.data;
      const ownerKeyId = callerOf(response).keyId;
      let profile = null;
      let storageState: unknown = null;
      if (body.profileId) {
        profile = await profiles.get(body.profileId, ownerKeyId);
        if (!profile) {
          profileNotFound(response);
          return;
        }
        storageState = await profiles.readState(body.profileId, ownerKeyId);
      }
      const engine: BrowserEngineName =
        body.engine ?? profile?.engine ?? config.browserEngine;
      const rendered = await renderWithBrowser(body.url, config, {
        engine,
        actions: body.actions,
        screenshot: body.includeScreenshot === true,
        fullPageScreenshot: body.fullPageScreenshot === true,
        capturePdf: body.capturePdf === true,
        captureMhtml: body.captureMhtml === true,
        captureConsole: body.captureConsole === true,
        captureNetwork: body.captureNetwork === true,
        collectRequests: body.captureNetwork === true || profile !== null,
        captureDownloads: body.captureDownloads,
        storageState: storageState ?? undefined,
        returnStorageState: profile !== null,
        visibleText: false,
      });
      tiers.browser.record(source);

      if (profile) {
        let host = 'unparseable';
        try {
          host = new URL(rendered.finalUrl).hostname;
        } catch {
          host = 'unparseable';
        }
        const requests = rendered.requests ?? [];
        await profiles.recordUse(profile.id, ownerKeyId, rendered.storageState ?? null, {
          at: new Date().toISOString(),
          host,
          engine,
          requests: requests.length,
          blockedRequests: requests.filter((entry) => entry.decision === 'blocked').length,
          downloads: rendered.downloads?.length ?? 0,
        });
      }

      const { storageState: _state, html, ...captures } = rendered;
      response.json({
        url: body.url,
        ...captures,
        ...(body.includeHtml ? { html } : {}),
        ...(profile ? { profileId: profile.id } : {}),
      });
    } catch (error) {
      next(error);
    } finally {
      gate.release();
    }
  });
  app.all('/api/browser/capture', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', 'Send a JSON body with a url field to capture a page.'),
  );

  app.post('/api/browser/profiles', async (request: Request, response: Response, next: NextFunction) => {
    try {
      if (!rateLimitOrReply(limiter, request, response)) return;
      const parsed = profileCreateRequest.safeParse(request.body);
      if (!parsed.success) {
        throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
      }
      const profile = await profiles.create(
        parsed.data.name,
        parsed.data.engine ?? config.browserEngine,
        callerOf(response).keyId,
      );
      logEvent('info', 'browser_profile_created', {
        requestId: requestIdOf(response),
        profileId: profile.id,
      });
      response.status(201).json(summarizeProfile(profile, profiles.encryptionMode));
    } catch (error) {
      next(error);
    }
  });
  app.get('/api/browser/profiles', async (request: Request, response: Response, next: NextFunction) => {
    try {
      const own = await profiles.list(callerOf(response).keyId);
      response.json({
        profiles: own.map((profile) => summarizeProfile(profile, profiles.encryptionMode)),
        count: own.length,
      });
    } catch (error) {
      next(error);
    }
  });
  app.all('/api/browser/profiles', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET, POST', ''),
  );

  app.get('/api/browser/profiles/:id', async (request: Request, response: Response, next: NextFunction) => {
    try {
      const profile = await profiles.get(
        String(request.params.id ?? ''),
        callerOf(response).keyId,
      );
      if (!profile) {
        profileNotFound(response);
        return;
      }
      response.json({
        ...summarizeProfile(profile, profiles.encryptionMode),
        privacyLog: profile.privacyLog,
      });
    } catch (error) {
      next(error);
    }
  });
  app.delete('/api/browser/profiles/:id', async (request: Request, response: Response, next: NextFunction) => {
    try {
      const deleted = await profiles.delete(
        String(request.params.id ?? ''),
        callerOf(response).keyId,
      );
      if (!deleted) {
        profileNotFound(response);
        return;
      }
      logEvent('info', 'browser_profile_deleted', {
        requestId: requestIdOf(response),
        profileId: String(request.params.id ?? ''),
      });
      response.json({ deleted: true });
    } catch (error) {
      next(error);
    }
  });
  app.all('/api/browser/profiles/:id', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET, DELETE', ''),
  );
}
