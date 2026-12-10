import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { ScrapeError } from '../guard/errors.js';
import { MapService } from '../map/siteMap.js';
import { callerOf } from '../keys/auth.js';
import { SearchService } from '../search/search.js';
import type { ConcurrencyGate } from '../security/inbound.js';
import { logEvent } from '../security/log.js';
import {
  describeIssues,
  methodNotAllowed,
  rateLimitOrReply,
  requestIdOf,
  sourceKey,
  type Limiter,
} from './shared.js';

// The map and search endpoints. Both are single requests that do their
// work before answering, so they run under the same inbound limits as a
// scrape: the per-source rate limit and the concurrency gate.

const mapRequest = z
  .object({
    url: z
      .string()
      .min(1, 'The url field is empty. Send a full web address.')
      .max(4096, 'The url is longer than 4096 characters. Send a shorter address.'),
    limit: z
      .number()
      .int('limit must be a whole number.')
      .min(1, 'limit must be at least 1.')
      .max(5000, 'limit can be at most 5000.')
      .default(1000),
  })
  .strict();

const searchRequest = z
  .object({
    query: z
      .string()
      .min(1, 'The query field is empty. Send the words to search for.')
      .max(300, 'The query is longer than 300 characters. Shorten it.'),
    limit: z
      .number()
      .int('limit must be a whole number.')
      .min(1, 'limit must be at least 1.')
      .max(10, 'limit can be at most 10. Search returns full page content, so results are kept few on purpose.')
      .default(5),
  })
  .strict();

export interface DiscoveryRoutesDeps {
  mapService: MapService;
  searchService: SearchService;
  limiter: Limiter;
  gate: ConcurrencyGate;
}

export function registerDiscoveryRoutes(app: Express, deps: DiscoveryRoutesDeps): void {
  const { mapService, searchService, limiter, gate } = deps;

  // Runs a handler under the concurrency gate, answering 429 when the
  // server is already busy, and always releasing the slot.
  const gated = async (
    request: Request,
    response: Response,
    work: () => Promise<void>,
  ): Promise<void> => {
    if (!gate.tryAcquire()) {
      logEvent('warn', 'concurrency_limited', {
        requestId: requestIdOf(response),
        path: request.path,
        active: gate.active,
        source: sourceKey(request),
      });
      response
        .status(429)
        .setHeader('Retry-After', '5')
        .json({
          error: {
            code: 'TOO_MANY_CONCURRENT',
            message: 'The server is busy with other work. Try again in a few seconds.',
            requestId: requestIdOf(response),
          },
        });
      return;
    }
    try {
      await work();
    } finally {
      gate.release();
    }
  };

  app.post('/api/map', async (request: Request, response: Response, next) => {
    if (!rateLimitOrReply(limiter, request, response)) return;
    try {
      await gated(request, response, async () => {
        const parsed = mapRequest.safeParse(request.body);
        if (!parsed.success) {
          throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
        }
        const outcome = await mapService.map(parsed.data.url, parsed.data.limit);
        response.json(outcome);
      });
    } catch (error) {
      next(error);
    }
  });
  app.all('/api/map', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', 'Send a JSON body with a url field to map a site.'),
  );

  app.post('/api/search', async (request: Request, response: Response, next) => {
    if (!rateLimitOrReply(limiter, request, response)) return;
    try {
      await gated(request, response, async () => {
        const parsed = searchRequest.safeParse(request.body);
        if (!parsed.success) {
          throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
        }
        const outcome = await searchService.search(parsed.data.query, parsed.data.limit, callerOf(response).keyId);
        response.json(outcome);
      });
    } catch (error) {
      next(error);
    }
  });
  app.all('/api/search', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', 'Send a JSON body with a query field to search.'),
  );
}
