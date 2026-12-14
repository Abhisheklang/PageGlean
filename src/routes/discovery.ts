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
      .max(10_000, 'limit can be at most 10000.')
      .default(1000),
    // Which discovery sources run. Sitemap, robots-declared sitemaps
    // and the link walk run by default; common-path probing, feeds
    // and certificate transparency are opt-in.
    sources: z
      .object({
        sitemap: z.boolean().optional(),
        robots: z.boolean().optional(),
        walk: z.boolean().optional(),
        commonPaths: z.boolean().optional(),
        feeds: z.boolean().optional(),
        certificateTransparency: z.boolean().optional(),
      })
      .strict()
      .optional(),
    maxDepth: z
      .number()
      .int('maxDepth must be a whole number.')
      .min(0, 'maxDepth can be 0 at the lowest, which walks only the seed page.')
      .max(5, 'maxDepth can be at most 5.')
      .optional(),
    maxWalkPages: z
      .number()
      .int('maxWalkPages must be a whole number.')
      .min(1, 'maxWalkPages must be at least 1.')
      .max(1000, 'maxWalkPages can be at most 1000.')
      .optional(),
    includeSubdomains: z.boolean().optional(),
  })
  .strict();

const hostname = z
  .string()
  .min(1, 'A site filter is empty. Send a host name like example.com.')
  .max(253, 'A site filter is longer than a host name can be.')
  .regex(/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/, 'A site filter must be a host name like example.com, without a scheme or path.');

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
      .max(50, 'limit can be at most 50, and at most 10 when full page content is returned.')
      .default(5),
    // Which source answers. 'auto' (the default) takes the first
    // operator-configured provider key, else the public Bing page.
    // A caller key in apiKey belongs to the named provider and is
    // sent only to that provider.
    provider: z.enum(['auto', 'bing', 'brave', 'tavily', 'exa']).optional(),
    apiKey: z
      .string()
      .min(1, 'The apiKey field is empty. Send the provider key or leave the field out.')
      .max(500, 'The apiKey is longer than 500 characters.')
      .optional(),
    mode: z.enum(['web', 'news', 'images']).optional(),
    site: hostname.optional(),
    excludeSites: z.array(hostname).max(20).optional(),
    language: z
      .string()
      .regex(/^[A-Za-z]{2,3}(-[A-Za-z]{2,4})?$/, 'language must be a language code like en, de or pt-BR.')
      .optional(),
    country: z
      .string()
      .regex(/^[A-Za-z]{2}$/, 'country must be a two-letter country code like US or DE.')
      .optional(),
    dateFrom: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'dateFrom must be a date like 2026-01-31.')
      .optional(),
    dateTo: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'dateTo must be a date like 2026-01-31.')
      .optional(),
    freshness: z.enum(['day', 'week', 'month', 'year']).optional(),
    // Return the hits with snippets and favicons only, without
    // scraping each result page.
    snippetOnly: z.boolean().optional(),
    includeFavicons: z.boolean().optional(),
  })
  .strict()
  .superRefine((request, ctx) => {
    if (!request.snippetOnly && request.limit > 10) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'limit can be at most 10 when full page content is returned. Send snippetOnly true for up to 50 hits without page content.',
      });
    }
    if (request.dateFrom && request.dateTo && request.dateFrom > request.dateTo) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'dateFrom is after dateTo. Swap them or widen the range.',
      });
    }
  });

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
    if (!(await gate.acquire(request.signal))) {
      logEvent('warn', 'concurrency_limited', {
        requestId: requestIdOf(response),
        path: request.path,
        active: gate.active,
        queued: gate.queued,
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
        const { url, limit, ...mapOptions } = parsed.data;
        const outcome = await mapService.map(url, limit, mapOptions);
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
        const { query, limit, ...options } = parsed.data;
        const outcome = await searchService.search(query, limit, callerOf(response).keyId, options);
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
