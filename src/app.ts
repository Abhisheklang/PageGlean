import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { AppConfig } from './config.js';
import { ScrapeError } from './guard/errors.js';
import { JobRunner, JobStore, summarizeJob } from './jobs/store.js';
import { MapService } from './map/siteMap.js';
import { ExtractService } from './extract/service.js';
import { RecipeStore } from './extract/recipes.js';
import { MonitorService } from './monitors/service.js';
import { MonitorStore } from './monitors/store.js';
import {
  callerOf,
  createAuthMiddleware,
  presentedCredential,
  sessionIdFrom,
  SessionStore,
} from './keys/auth.js';
import { MetricsRegistry } from './distribution/metrics.js';
import { prefixMarkdown, targetFromPrefixPath } from './distribution/prefix.js';
import { ApiKeyStore } from './keys/store.js';
import { buildOpenApiSpec } from './openapi/spec.js';
import { registerDiscoveryRoutes } from './routes/discovery.js';
import { registerConfigRoutes } from './routes/config.js';
import { registerExtractRoutes } from './routes/extract.js';
import { registerFileRoutes } from './routes/files.js';
import { registerBrowserRoutes } from './routes/browser.js';
import { registerJobRoutes, resumePersistedJobs } from './routes/jobs.js';
import { BrowserProfileStore } from './render/profiles.js';
import { registerKeyRoutes } from './routes/keys.js';
import { registerLlmRoutes } from './routes/llm.js';
import { registerExportRoutes } from './routes/export.js';
import { registerMonitorRoutes } from './routes/monitors.js';
import { registerPickRoutes } from './routes/pick.js';
import { registerSpeechRoutes } from './routes/speech.js';
import {
  describeIssues,
  methodNotAllowed,
  rateLimitOrReply,
  requestIdOf,
  sendError,
  sendTooMany,
  sourceKey,
} from './routes/shared.js';
import { browserActionsSchema } from './render/actions.js';
import { WebhookService } from './webhooks/deliver.js';
import { ScrapeService } from './scrape/service.js';
import { pageControlsSchema } from './scrape/options.js';
import { SearchService } from './search/search.js';
import { securityHeaders } from './security/headers.js';
import { ConcurrencyGate, RateLimiter } from './security/inbound.js';
import { createTierLimits } from './security/tiers.js';
import { logEvent } from './security/log.js';
import { SnapshotStore } from './snapshots/store.js';

// Strict on purpose: a body carrying fields this API does not define is
// refused, not silently trimmed, so a caller can never smuggle a setting
// (a private-address switch, say) past the server in an extra field.
const scrapeRequest = z
  .object({
    url: z
      .string({ error: 'Send a JSON body with a url field.' })
      .min(1, 'The url field is empty. Send a full web address.')
      .max(4096, 'The url is longer than 4096 characters. Send a shorter address.'),
    actions: browserActionsSchema.optional(),
    includeScreenshot: z.boolean().optional(),
    privacyMode: z.boolean().optional(),
    format: z.enum(['citations']).optional(),
    includeEmbeddings: z.boolean().optional(),
    transcribeMedia: z.boolean().optional(),
    includeHtml: z.boolean().optional(),
    // Caller page controls and output shaping; the schema lives with
    // the scrape service so the route and the service cannot drift.
    ...pageControlsSchema,
  })
  .strict();

interface BodyParserError extends Error {
  type?: string;
  status?: number;
}

// JSON body limits differ per endpoint, and the limit is written down
// for each: a single scrape needs 32 KB; crawl, map, search and batch
// bodies carry lists and patterns, so they get 256 KB. The parse
// endpoint takes raw file bytes instead and is skipped here; its own
// byte cap is applied on the route.
const LARGE_JSON_PATHS = [
  '/api/crawl',
  '/api/batch',
  '/api/map',
  '/api/search',
  '/api/extract',
  '/api/compare',
  '/api/recipes',
  '/api/infer-schema',
  '/api/ask',
  '/api/entities',
];

export function createApp(config: AppConfig): express.Express {
  const app = express();
  const snapshots = config.snapshotsEnabled
    ? new SnapshotStore(path.resolve(config.dataDir, 'snapshots'), config.snapshotMaxBytes)
    : null;
  const service = new ScrapeService(config, snapshots ?? undefined);
  const recipeStore = new RecipeStore(path.resolve(config.dataDir));
  const extractService = new ExtractService(config, service, snapshots, recipeStore);
  const monitorStore = new MonitorStore(path.resolve(config.dataDir));
  const mapService = new MapService(config);
  const searchService = new SearchService(config, service);
  const jobStore = new JobStore(config.jobTtlMs, config.maxStoredJobs, {
    ...(config.jobsPersist ? { persistDir: path.resolve(config.dataDir) } : {}),
  });
  const jobRunner = new JobRunner(config.maxConcurrentJobs, 20);
  jobRunner.onChange = () => jobStore.touch();
  const webhooks = new WebhookService(config);
  // A finished job with a webhook registered gets one delivery
  // attempt sequence; the record lands on the job itself.
  jobRunner.onFinish = (job) => {
    if (!job.webhook) return;
    void webhooks
      .deliver(job.webhook, 'job.completed', { job: summarizeJob(job) })
      .then((delivery) => {
        job.deliveries.push(delivery);
        jobStore.touch();
      })
      .catch((error: unknown) => {
        logEvent('error', 'job_webhook_error', {
          jobId: job.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  };
  const monitorService = new MonitorService({
    config,
    scrapeService: service,
    snapshots,
    store: monitorStore,
    jobStore,
    jobRunner,
    webhooks,
  });
  monitorService.start();
  const rateLimiter = new RateLimiter(config.rateLimitMax, config.rateLimitWindowMs);
  const gate = new ConcurrencyGate(config.maxConcurrentScrapes, config.maxQueuedScrapes);
  const tiers = createTierLimits(config);
  const keyStore = new ApiKeyStore(path.resolve(config.dataDir));
  const sessions = new SessionStore();
  const metrics = new MetricsRegistry();
  const authDeps = { config, store: keyStore, sessions, tiers };

  app.disable('x-powered-by');

  app.use((request: Request, response: Response, next: NextFunction) => {
    const requestId = randomUUID();
    response.locals.requestId = requestId;
    response.setHeader('X-Request-Id', requestId);
    const startedAt = Date.now();
    const source = sourceKey(request);
    response.on('finish', () => {
      metrics.record(request.method, request.path, response.statusCode, Date.now() - startedAt);
      if (request.path.startsWith('/api/')) {
        logEvent('info', 'request_completed', {
          requestId,
          method: request.method,
          path: request.path,
          status: response.statusCode,
          durationMs: Date.now() - startedAt,
          source,
        });
      }
    });
    next();
  });

  app.use(securityHeaders);

  // Gzip for text responses over 1 KB: the playground assets, the
  // OpenAPI document and scrape results are mostly text and shrink
  // to about a quarter of their size. The newline-delimited job
  // stream is left alone so each finished page reaches the caller
  // as it completes instead of waiting in a compression buffer.
  // Key and admin answers are left alone too: they can carry a
  // freshly minted key beside caller-chosen text, and compressed
  // length is a side channel a secret should not sit next to.
  app.use(
    compression({
      threshold: 1024,
      filter: (request, response) =>
        !request.path.endsWith('/stream') &&
        !request.path.startsWith('/api/keys') &&
        !request.path.startsWith('/api/admin') &&
        compression.filter(request, response),
    }),
  );

  // The blocked-address tier. Once a source has spent its minute of
  // blocked attempts, every data endpoint answers 429 until the oldest
  // attempt ages out. Key management, the dashboard session and the
  // OpenAPI document stay reachable: locking the operator out of the
  // dashboard because someone else probed the API would be its own
  // denial of service.
  const TIER_EXEMPT_PREFIXES = ['/api/keys', '/api/admin', '/api/openapi.json'];
  app.use((request: Request, response: Response, next: NextFunction) => {
    if (
      request.path.startsWith('/api/') &&
      !TIER_EXEMPT_PREFIXES.some((prefix) => request.path.startsWith(prefix))
    ) {
      const source = sourceKey(request);
      if (tiers.blocked.exceeded(source)) {
        logEvent('warn', 'tier_blocked_limited', {
          requestId: requestIdOf(response),
          path: request.path,
          source,
        });
        sendTooMany(
          response,
          tiers.blocked.retryAfterSeconds(source),
          'Too many requests from this address tried to fetch blocked addresses. Wait for the time in the Retry-After header and try again.',
        );
        return;
      }
    }
    next();
  });

  const smallJson = express.json({ limit: '32kb' });
  const largeJson = express.json({ limit: '256kb' });
  app.use((request: Request, response: Response, next: NextFunction) => {
    if (request.path === '/api/parse') {
      next();
      return;
    }
    if (LARGE_JSON_PATHS.some((prefix) => request.path === prefix || request.path.startsWith(`${prefix}/`))) {
      largeJson(request, response, next);
      return;
    }
    smallJson(request, response, next);
  });

  // The built server serves dist/public, where the build puts the
  // minified playground assets; running from source serves the
  // readable files in the repository's public folder.
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const builtPublicDir = path.join(moduleDir, 'public');
  const publicDir = existsSync(path.join(builtPublicDir, 'index.html'))
    ? builtPublicDir
    : path.resolve(moduleDir, '..', 'public');
  // cacheControl off so the header middleware's no-store on the page
  // itself is not overwritten by the static sender. The assets the
  // page loads get a short cache lifetime instead: they carry no
  // version in their address, so five minutes is the trade between
  // repeat visits re-downloading them and a deploy taking effect.
  // The ETag still revalidates them after that.
  app.use(
    express.static(publicDir, {
      index: 'index.html',
      cacheControl: false,
      setHeaders: (response, filePath) => {
        if (!filePath.endsWith('.html')) {
          response.setHeader('Cache-Control', 'public, max-age=300');
        }
      },
    }),
  );

  // Liveness only. Version and dependency detail are not served here;
  // callers learn nothing from this endpoint beyond "the process is up".
  // Key authentication for the data routes. Key management, the
  // dashboard session and the OpenAPI document authenticate
  // themselves and are exempt inside the middleware.
  app.use(createAuthMiddleware(authDeps));
  registerKeyRoutes(app, authDeps);

  app.get('/health', (_request: Request, response: Response) => {
    response.json({ ok: true });
  });
  app.all('/health', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET', ''),
  );

  // The two distribution routes that live outside /api/: Prometheus
  // metrics and the prefix reading route. The auth middleware guards
  // /api/ only, so these check credentials themselves with the same
  // rules: open on an open server, and on a keys-required server an
  // admin session or a valid key (with the scrape scope for /read/).
  // A presented key is always verified, never ignored. Metrics reads
  // are verified but not metered, so a Prometheus scrape does not
  // spend a key's quota; /read/ is metered like the scrape it runs.
  const distributionCaller = async (
    request: Request,
    response: Response,
    scope: 'scrape' | null,
  ): Promise<boolean> => {
    if (sessions.valid(sessionIdFrom(request))) {
      response.locals.caller = { keyId: null, scopes: null, viaAdmin: true };
      return true;
    }
    const presented = presentedCredential(request);
    if (!presented) {
      if (!config.requireKeys) return true;
      sendError(
        response,
        401,
        'UNAUTHORIZED',
        'This server requires an API key. Send your pg- key in the Authorization header as a Bearer token. Keys are created in the dashboard.',
      );
      return false;
    }
    const outcome = await keyStore.verify(presented);
    if ('failure' in outcome) {
      sendError(
        response,
        401,
        'UNAUTHORIZED',
        'That API key was not accepted. Check the key and try again, or create a new one in the dashboard.',
      );
      return false;
    }
    const { record } = outcome;
    if (scope && !record.scopes.includes(scope)) {
      sendError(
        response,
        403,
        'FORBIDDEN',
        `This key does not carry the ${scope} scope this endpoint needs. Create a key with that scope in the dashboard, or use a key that has it.`,
      );
      return false;
    }
    if (scope) {
      const minute = keyStore.checkMinute(record);
      if (!minute.allowed) {
        sendTooMany(
          response,
          minute.retryAfterSeconds,
          `This key is past its limit of ${record.rateLimitPerMinute} requests per minute. Wait for the time in the Retry-After header and try again.`,
        );
        return false;
      }
      if (keyStore.quotaExceeded(record)) {
        sendTooMany(
          response,
          keyStore.quotaRetryAfterSeconds(),
          `This key has used its monthly quota of ${record.monthlyQuota} requests. The quota resets on the first of next month.`,
          'QUOTA_EXCEEDED',
        );
        return false;
      }
      keyStore.recordUse(record);
    }
    response.locals.caller = { keyId: record.id, scopes: record.scopes, viaAdmin: false };
    return true;
  };

  app.get('/metrics', async (request: Request, response: Response) => {
    if (!(await distributionCaller(request, response, null))) return;
    const jobs = jobStore.list();
    response
      .status(200)
      .setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
      .send(
        metrics.render({
          jobsStored: jobs.length,
          jobsRunning: jobs.filter((job) => job.status === 'running').length,
          jobsQueued: jobs.filter((job) => job.status === 'queued').length,
        }),
      );
  });
  app.all('/metrics', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET', ''),
  );

  // GET /read/<address>: the page as markdown, for tools that can
  // only fetch a URL. It runs the ordinary scrape pipeline with the
  // ordinary limits; the answer is markdown text with a short front
  // matter block, not JSON.
  app.get('/read/*splat', async (request: Request, response: Response, next: NextFunction) => {
    try {
      if (!(await distributionCaller(request, response, 'scrape'))) return;
      const queryIndex = request.originalUrl.indexOf('?');
      const target = targetFromPrefixPath(
        request.path,
        queryIndex === -1 ? '' : request.originalUrl.slice(queryIndex + 1),
      );
      if (!target) {
        sendError(
          response,
          400,
          'INVALID_URL',
          'Put the full page address after /read/, for example /read/https://example.com/article. Only http and https addresses are read.',
        );
        return;
      }
      if (tiers.blocked.exceeded(sourceKey(request))) {
        sendTooMany(
          response,
          tiers.blocked.retryAfterSeconds(sourceKey(request)),
          'Too many requests from this address tried to fetch blocked addresses. Wait for the time in the Retry-After header and try again.',
        );
        return;
      }
      if (!rateLimitOrReply(rateLimiter, request, response)) return;
      if (!(await gate.acquire(request.signal))) {
        response
          .status(429)
          .setHeader('Retry-After', '5')
          .json({
            error: {
              code: 'TOO_MANY_CONCURRENT',
              message: 'The server is busy with other scrapes. Try again in a few seconds.',
              requestId: requestIdOf(response),
            },
          });
        return;
      }
      try {
        const result = await service.scrape(target, {
          ownerKeyId: callerOf(response).keyId,
        });
        response
          .status(200)
          .setHeader('Content-Type', 'text/markdown; charset=utf-8')
          .send(prefixMarkdown(result));
      } finally {
        gate.release();
      }
    } catch (error) {
      next(error);
    }
  });
  app.all('/read/*splat', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET', 'Put the page address after /read/.'),
  );

  app.post('/api/scrape', async (request: Request, response: Response, next: NextFunction) => {
    const requestId = requestIdOf(response);
    if (!rateLimitOrReply(rateLimiter, request, response)) return;
    const source = sourceKey(request);
    if (tiers.browser.exceeded(source)) {
      logEvent('warn', 'tier_browser_limited', { requestId, path: request.path, source });
      sendTooMany(
        response,
        tiers.browser.retryAfterSeconds(source),
        'This address has used its allowance of browser-rendered scrapes for the moment. Wait for the time in the Retry-After header and try again.',
      );
      return;
    }
    if (!(await gate.acquire(request.signal))) {
      logEvent('warn', 'concurrency_limited', {
        requestId,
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
            message: 'The server is busy with other scrapes. Try again in a few seconds.',
            requestId,
          },
        });
      return;
    }
    try {
      const parsed = scrapeRequest.safeParse(request.body);
      if (!parsed.success) {
        logEvent('warn', 'validation_failed', { requestId, path: request.path });
        throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
      }
      const { url, ...options } = parsed.data;
      const result = await service.scrape(url, { ...options, ownerKeyId: callerOf(response).keyId });
      if (result.engine === 'browser') tiers.browser.record(source);
      response.json(result);
    } catch (error) {
      next(error);
    } finally {
      gate.release();
    }
  });
  app.all('/api/scrape', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', 'Send a JSON body with a url field.'),
  );

  registerJobRoutes(app, {
    config,
    service,
    store: jobStore,
    runner: jobRunner,
    limiter: rateLimiter,
    webhooks,
  });
  registerBrowserRoutes(app, {
    config,
    profiles: new BrowserProfileStore(config),
    limiter: rateLimiter,
    gate,
    tiers,
  });
  // Jobs a restart left unfinished resume from their saved frontier
  // or batch position; paused jobs stay paused for their caller.
  resumePersistedJobs({
    config,
    service,
    store: jobStore,
    runner: jobRunner,
    limiter: rateLimiter,
    webhooks,
  });
  registerDiscoveryRoutes(app, {
    mapService,
    searchService,
    limiter: rateLimiter,
    gate,
  });
  registerFileRoutes(app, {
    snapshots,
    parseMaxBytes: config.parseMaxBytes,
    limiter: rateLimiter,
    gate,
    config,
  });
  registerExtractRoutes(app, {
    config,
    extractService,
    recipes: recipeStore,
    snapshots,
    limiter: rateLimiter,
    gate,
    tiers,
  });
  registerLlmRoutes(app, {
    config,
    scrapeService: service,
    extractService,
    snapshots,
    jobStore,
    limiter: rateLimiter,
    gate,
  });
  registerConfigRoutes(app, { config });
  registerSpeechRoutes(app, { config, limiter: rateLimiter, gate });
  registerPickRoutes(app, { service, limiter: rateLimiter, gate, tiers });
  registerExportRoutes(app, { config, jobStore, snapshots, limiter: rateLimiter });
  registerMonitorRoutes(app, {
    monitorService,
    store: monitorStore,
    snapshotsEnabled: snapshots !== null,
    limiter: rateLimiter,
    webhooks,
  });

  // The OpenAPI document for the whole API, built from the operation
  // table the coverage test checks against the registered routes.
  // The document never changes while the server runs, so it is
  // serialized once here and served with an ETag and a short cache
  // lifetime; a caller holding the current copy gets a 304.
  const openApiBody = JSON.stringify(buildOpenApiSpec());
  // Weak, because the same document also goes out gzipped and the
  // two encodings are different bytes for one meaning.
  const openApiEtag = `W/"${createHash('sha256').update(openApiBody).digest('base64url').slice(0, 27)}"`;
  app.get('/api/openapi.json', (request: Request, response: Response) => {
    response.setHeader('Cache-Control', 'public, max-age=300');
    response.setHeader('ETag', openApiEtag);
    const presented = request.headers['if-none-match'];
    const matches =
      presented !== undefined &&
      presented
        .split(',')
        .map((value) => value.trim().replace(/^W\//, ''))
        .some((value) => value === openApiEtag.replace(/^W\//, '') || value === '*');
    if (matches) {
      response.status(304).end();
      return;
    }
    response
      .status(200)
      .setHeader('Content-Type', 'application/json; charset=utf-8')
      .send(openApiBody);
  });

  app.use((_request: Request, response: Response) => {
    response.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message:
          'That route does not exist. The API endpoints are POST /api/scrape, POST /api/extract, POST /api/compare, POST /api/infer-schema, POST /api/ask, POST /api/entities, POST /api/crawl, POST /api/map, POST /api/batch, POST /api/search, POST /api/parse, POST /api/speech, POST /api/browser/capture, the browser profile endpoints under /api/browser/profiles, POST /api/pick/preview, POST /api/export/quarry, the recipe endpoints under /api/recipes, the monitor and schedule endpoints under /api/monitors and /api/schedules, GET /api/snapshots, the key endpoints under /api/keys, GET /api/config/summary, GET /read/{address} for a page as markdown, GET /metrics for Prometheus counts, and GET /api/openapi.json, which describes every route.',
        requestId: requestIdOf(response),
      },
    });
  });

  app.use((error: unknown, request: Request, response: Response, _next: NextFunction) => {
    const requestId = requestIdOf(response);
    if (error instanceof ScrapeError) {
      if (error.code === 'BLOCKED_ADDRESS') {
        tiers.blocked.record(sourceKey(request));
        // The hostname is the caller's own input; the resolved address is
        // deliberately not logged with it beyond this event existing.
        let host = 'unparseable';
        try {
          host = new URL(String((request.body as { url?: unknown } | undefined)?.url ?? '')).hostname;
        } catch {
          host = 'unparseable';
        }
        logEvent('warn', 'ssrf_blocked', {
          requestId,
          host,
          source: sourceKey(request),
          ...error.logFields,
        });
      } else if (error.httpStatus >= 500) {
        logEvent('error', 'scrape_failed', { requestId, code: error.code });
      }
      response
        .status(error.httpStatus)
        .json({ error: { code: error.code, message: error.message, requestId } });
      return;
    }
    const bodyError = error as BodyParserError;
    if (bodyError?.type === 'entity.too.large') {
      logEvent('warn', 'body_too_large', { requestId, path: request.path });
      const message = request.path.startsWith('/api/parse')
        ? `The uploaded file is larger than the ${Math.round(config.parseMaxBytes / (1024 * 1024))} MB upload limit. Send a smaller file.`
        : request.path.startsWith('/api/batch')
          ? 'The request body is larger than 256 KB. A batch holds at most 500 URLs; split the list and send it as two batches.'
          : request.path.startsWith('/api/scrape')
            ? 'The request body is larger than 32 KB. A scrape request only needs a url field.'
            : 'The request body is larger than the limit for this endpoint. Send a smaller body.';
      response.status(413).json({
        error: { code: 'PAYLOAD_TOO_LARGE', message, requestId },
      });
      return;
    }
    if (error instanceof URIError) {
      // Express cannot decode a malformed percent escape in a path
      // parameter (for example /api/snapshots/%ZZ) and throws before
      // any route runs. That is the caller's bad address, not a
      // server fault, so it answers as a plain 400 like every other
      // malformed request.
      logEvent('warn', 'validation_failed', { requestId, path: request.path });
      response.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: 'The request address could not be read. Check it for stray characters and try again.',
          requestId,
        },
      });
      return;
    }
    if (error instanceof SyntaxError || bodyError?.type === 'entity.parse.failed') {
      logEvent('warn', 'validation_failed', { requestId, path: request.path });
      response.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: 'The request body was not valid JSON. Send a JSON object with the fields the endpoint documents.',
          requestId,
        },
      });
      return;
    }
    // The real error is written to the server log with the request ID.
    // The caller gets the ID and nothing else internal.
    logEvent('error', 'server_error', {
      requestId,
      errorName: error instanceof Error ? error.name : 'Unknown',
      detail: error instanceof Error ? error.message : String(error),
    });
    response.status(500).json({
      error: {
        code: 'INTERNAL',
        message: 'Something went wrong inside PageGlean. Try again, and if it keeps happening, quote the request ID from this response to whoever runs the server.',
        requestId,
      },
    });
  });

  return app;
}
