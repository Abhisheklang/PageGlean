import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { ScrapeError } from '../guard/errors.js';
import {
  adminProof,
  adminTokenMatches,
  clearedSessionCookieHeader,
  sessionCookieHeader,
  sessionIdFrom,
  SessionStore,
  type AuthDeps,
} from '../keys/auth.js';
import { KEY_SCOPES, keyMetadata, type ApiKeyStore } from '../keys/store.js';
import { logEvent } from '../security/log.js';
import { authFailKey } from '../security/tiers.js';
import {
  describeIssues,
  methodNotAllowed,
  requestIdOf,
  sendError,
  sendTooMany,
  sourceKey,
} from './shared.js';

// Key management and the dashboard session. These routes are the one
// place a full key is ever shown: in the response to the create and
// rotate calls, and nowhere else. Listing shows metadata only.
//
// Proof of being the operator is an admin session cookie or the
// admin token itself. Cookie based changes also need the
// X-PageGlean-Admin header: a cookie travels with every request the
// browser makes, including ones another site starts, so a state
// changing call must carry a header only this dashboard sets. The
// admin-read scope on a pg- key can read the list and usage, and can
// never create, revoke or rotate.

const sessionRequest = z
  .object({
    token: z
      .string({ required_error: 'Send the admin token in the token field.' })
      .min(1, 'The token field is empty.')
      .max(512, 'The token is longer than 512 characters.'),
  })
  .strict();

const createKeyRequest = z
  .object({
    name: z
      .string()
      .min(1, 'The name field is empty. Give the key a name that says what it is for.')
      .max(100, 'The name is longer than 100 characters. Shorten it.'),
    scopes: z
      .array(z.enum(KEY_SCOPES))
      .min(1, 'Give the key at least one scope.')
      .max(KEY_SCOPES.length, 'A key cannot carry the same scope twice over the full list.'),
    rateLimitPerMinute: z
      .number()
      .int('rateLimitPerMinute must be a whole number.')
      .min(1, 'rateLimitPerMinute must be at least 1.')
      .max(100_000, 'rateLimitPerMinute can be at most 100000.')
      .optional(),
    monthlyQuota: z
      .number()
      .int('monthlyQuota must be a whole number.')
      .min(0, 'monthlyQuota can be 0 at the lowest, which means no quota.')
      .max(100_000_000, 'monthlyQuota can be at most 100000000.')
      .optional(),
    expiresAt: z
      .string()
      .max(40, 'expiresAt is longer than 40 characters. Send an ISO date and time.')
      .optional(),
  })
  .strict();

export interface KeyRoutesDeps extends AuthDeps {
  config: AppConfig;
  store: ApiKeyStore;
  sessions: SessionStore;
}

export function registerKeyRoutes(app: Express, deps: KeyRoutesDeps): void {
  const { config, store, sessions, tiers } = deps;

  const managementOff = (response: Response): boolean => {
    if (config.adminToken) return false;
    sendError(
      response,
      404,
      'KEY_MANAGEMENT_OFF',
      'Key management is off because PAGEGLEAN_ADMIN_TOKEN is not set on this server. Set it and restart to use API keys and the dashboard.',
    );
    return true;
  };

  // Guards a key management route. Reads may be proven by an
  // admin-read key; changes need the session or the token, and a
  // session based change needs the dashboard header.
  const guard = async (
    request: Request,
    response: Response,
    mode: 'read' | 'change',
  ): Promise<boolean> => {
    if (managementOff(response)) return false;
    const proof = await adminProof(request, deps, { allowReadKey: mode === 'read' });
    if (!proof) {
      logEvent('warn', 'key_management_denied', {
        requestId: requestIdOf(response),
        path: request.path,
        source: sourceKey(request),
      });
      sendError(
        response,
        401,
        'UNAUTHORIZED',
        'Key management needs the dashboard session or the admin token. Sign in on the dashboard first.',
      );
      return false;
    }
    if (mode === 'change' && proof.kind === 'session' && request.header('x-pageglean-admin') !== '1') {
      sendError(
        response,
        403,
        'FORBIDDEN',
        'This change must come from the dashboard. Reload the dashboard and try again.',
      );
      return false;
    }
    return true;
  };

  app.post('/api/admin/session', async (request: Request, response: Response, next) => {
    try {
      if (managementOff(response)) return;
      const source = sourceKey(request);
      const failKey = authFailKey(source, null);
      if (tiers.authFail.exceeded(failKey)) {
        sendTooMany(
          response,
          tiers.authFail.retryAfterSeconds(failKey),
          'Too many failed sign-in attempts. Wait for the time in the Retry-After header and try again.',
        );
        return;
      }
      const parsed = sessionRequest.safeParse(request.body);
      if (!parsed.success) {
        throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
      }
      if (!adminTokenMatches(parsed.data.token, config.adminToken)) {
        tiers.authFail.record(failKey);
        logEvent('warn', 'admin_signin_failed', { requestId: requestIdOf(response), source });
        sendError(response, 401, 'UNAUTHORIZED', 'That admin token was not accepted. Check it and try again.');
        return;
      }
      // A fresh sign-in replaces any session the browser already held.
      sessions.drop(sessionIdFrom(request));
      const id = sessions.create();
      response.setHeader('Set-Cookie', sessionCookieHeader(id, request.secure));
      logEvent('info', 'admin_signed_in', { requestId: requestIdOf(response), source });
      response.json({ signedIn: true });
    } catch (error) {
      next(error);
    }
  });

  app.delete('/api/admin/session', (request: Request, response: Response) => {
    sessions.drop(sessionIdFrom(request));
    response.setHeader('Set-Cookie', clearedSessionCookieHeader(request.secure));
    response.json({ signedIn: false });
  });

  app.get('/api/admin/session', (request: Request, response: Response) => {
    response.json({ signedIn: sessions.valid(sessionIdFrom(request)) });
  });

  app.all('/api/admin/session', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET, POST, DELETE', ''),
  );

  app.post('/api/keys', async (request: Request, response: Response, next) => {
    try {
      if (!(await guard(request, response, 'change'))) return;
      const parsed = createKeyRequest.safeParse(request.body);
      if (!parsed.success) {
        throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
      }
      const { name, scopes, rateLimitPerMinute, monthlyQuota, expiresAt } = parsed.data;
      let expires: string | null = null;
      if (expiresAt !== undefined) {
        const at = Date.parse(expiresAt);
        if (!Number.isFinite(at) || at <= Date.now()) {
          throw new ScrapeError(
            'INVALID_REQUEST',
            'expiresAt must be a date and time in the future, in ISO form, for example 2027-01-01T00:00:00.000Z.',
          );
        }
        expires = new Date(at).toISOString();
      }
      const { record, fullKey } = await store.create({
        name,
        scopes: [...new Set(scopes)],
        rateLimitPerMinute: rateLimitPerMinute ?? config.keyRateLimitPerMinute,
        monthlyQuota: monthlyQuota ?? config.keyMonthlyQuota,
        expiresAt: expires,
      });
      logEvent('info', 'key_created', { requestId: requestIdOf(response), keyId: record.id });
      response.status(201).json({ key: keyMetadata(record), secret: fullKey });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/keys', async (request: Request, response: Response) => {
    if (!(await guard(request, response, 'read'))) return;
    const keys = await store.list();
    response.json({ keys: keys.map(keyMetadata), count: keys.length });
  });

  app.all('/api/keys', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET, POST', ''),
  );

  app.get('/api/keys/:id/usage', async (request: Request, response: Response) => {
    if (!(await guard(request, response, 'read'))) return;
    const id = String(request.params.id ?? '');
    const record = await store.get(id);
    if (!record) {
      sendError(response, 404, 'KEY_NOT_FOUND', 'No key with that ID exists. List keys with GET /api/keys.');
      return;
    }
    response.json({ keyId: record.id, name: record.name, ...store.usageFor(record.id) });
  });

  app.post('/api/keys/:id/revoke', async (request: Request, response: Response) => {
    if (!(await guard(request, response, 'change'))) return;
    const record = await store.revoke(String(request.params.id ?? ''));
    if (!record) {
      sendError(response, 404, 'KEY_NOT_FOUND', 'No key with that ID exists. List keys with GET /api/keys.');
      return;
    }
    logEvent('info', 'key_revoked', { requestId: requestIdOf(response), keyId: record.id });
    response.json({ key: keyMetadata(record) });
  });

  app.post('/api/keys/:id/rotate', async (request: Request, response: Response) => {
    if (!(await guard(request, response, 'change'))) return;
    const rotated = await store.rotate(String(request.params.id ?? ''));
    if (!rotated) {
      sendError(response, 404, 'KEY_NOT_FOUND', 'No key with that ID exists. List keys with GET /api/keys.');
      return;
    }
    logEvent('info', 'key_rotated', { requestId: requestIdOf(response), keyId: rotated.record.id });
    response.json({ key: keyMetadata(rotated.record), secret: rotated.fullKey });
  });

  app.all('/api/keys/:id/usage', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET', ''),
  );
  app.all('/api/keys/:id/revoke', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', ''),
  );
  app.all('/api/keys/:id/rotate', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', ''),
  );
}
