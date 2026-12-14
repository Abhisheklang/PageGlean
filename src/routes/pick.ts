import type { Express, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { ScrapeError } from '../guard/errors.js';
import { callerOf } from '../keys/auth.js';
import { buildPickPreview } from '../pick/preview.js';
import type { ScrapeService } from '../scrape/service.js';
import type { ConcurrencyGate } from '../security/inbound.js';
import { logEvent } from '../security/log.js';
import type { TierLimits } from '../security/tiers.js';
import {
  describeIssues,
  methodNotAllowed,
  rateLimitOrReply,
  requestIdOf,
  sourceKey,
  type Limiter,
} from './shared.js';

// The page-pick endpoint behind the playground's Extract tab. The
// server fetches the page through the same guarded scrape pipeline
// as any scrape (robots, address guard, browser escalation) and
// returns an inert, script-stripped rendering built by
// pick/preview.ts. The playground displays that rendering and turns
// clicks on it into CSS selectors for the schema builder. The
// endpoint runs under the scrape concurrency gate and the inbound
// rate limit, and counts toward the browser tier when the scrape
// escalated, exactly as a scrape does.

const MAX_PREVIEW_HTML_CHARS = 2_000_000;

const pickPreviewRequest = z
  .object({
    url: z
      .string()
      .min(1, 'The url field is empty. Send a full web address.')
      .max(4096, 'The url is longer than 4096 characters. Send a shorter address.'),
  })
  .strict();

export interface PickRouteDeps {
  service: ScrapeService;
  limiter: Limiter;
  gate: ConcurrencyGate;
  tiers: TierLimits;
}

export function registerPickRoutes(app: Express, deps: PickRouteDeps): void {
  app.post(
    '/api/pick/preview',
    async (request: Request, response: Response, next: NextFunction) => {
      const requestId = requestIdOf(response);
      if (!rateLimitOrReply(deps.limiter, request, response)) return;
      if (!(await deps.gate.acquire(request.signal))) {
        logEvent('warn', 'concurrency_limited', {
          requestId,
          path: request.path,
          active: deps.gate.active,
          source: sourceKey(request),
        });
        response
          .status(429)
          .setHeader('Retry-After', '5')
          .json({
            error: {
              code: 'TOO_MANY_CONCURRENT',
              message: 'The server is busy with other scrapes. Try again in a few seconds.',
              requestId,
            },
          });
        return;
      }
      try {
        const parsed = pickPreviewRequest.safeParse(request.body);
        if (!parsed.success) {
          logEvent('warn', 'validation_failed', { requestId, path: request.path });
          throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
        }
        const internal = await deps.service.scrapeInternal(parsed.data.url, {
          ownerKeyId: callerOf(response).keyId,
        });
        if (internal.result.engine === 'browser') {
          deps.tiers.browser.record(sourceKey(request));
        }
        if (!internal.html) {
          throw new ScrapeError(
            'NOT_A_PAGE',
            'That address did not serve a page, so there is nothing to pick from. Pick from a page address instead.',
          );
        }
        if (internal.html.length > MAX_PREVIEW_HTML_CHARS) {
          throw new ScrapeError(
            'PAGE_TOO_LARGE',
            `The page's HTML is longer than ${MAX_PREVIEW_HTML_CHARS} characters, past the limit for the pick view. Pick from a smaller page, or write the schema by hand.`,
          );
        }
        response.json({
          url: parsed.data.url,
          finalUrl: internal.result.finalUrl,
          title: internal.result.title,
          engine: internal.result.engine,
          snapshotId: internal.result.snapshotId ?? null,
          html: buildPickPreview(internal.html, internal.result.finalUrl),
        });
      } catch (error) {
        next(error);
      } finally {
        deps.gate.release();
      }
    },
  );
  app.all('/api/pick/preview', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', 'Send a JSON body with a url field.'),
  );
}
