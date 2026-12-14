import type { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { runCrawl, type CrawlOptions } from '../crawl/crawler.js';
import { generateScraperScript } from '../crawl/scriptExport.js';
import { ScrapeError } from '../guard/errors.js';
import {
  JobRunner,
  JobStore,
  summarizeJob,
  type Job,
  type JobKind,
  type JobRequest,
} from '../jobs/store.js';
import { runBatch } from '../jobs/work.js';
import { callerOf, visibleToCaller } from '../keys/auth.js';
import type { ScrapeService } from '../scrape/service.js';
import { logEvent } from '../security/log.js';
import type { WebhookConfig, WebhookService } from '../webhooks/deliver.js';
import {
  describeIssues,
  methodNotAllowed,
  rateLimitOrReply,
  requestIdOf,
  sendError,
  sourceKey,
  type Limiter,
} from './shared.js';

// The crawl and batch endpoints. Both create a job, answer 202 with its
// ID, and serve the job back through status and results endpoints; a
// DELETE asks the job to stop, and pause and resume endpoints stop a
// job between pages and carry it on from its saved frontier. Jobs
// persist in the data directory, so a restart resumes unfinished work
// instead of losing it. The two kinds share one set of handlers,
// parameterized by kind, so their shapes cannot drift apart.

const urlField = z
  .string()
  .min(1, 'The url field is empty. Send a full web address.')
  .max(4096, 'The url is longer than 4096 characters. Send a shorter address.');

const budgetField = z
  .object({
    maxTokens: z
      .number()
      .int('budget.maxTokens must be a whole number.')
      .min(1, 'budget.maxTokens must be at least 1.')
      .max(10_000_000, 'budget.maxTokens can be at most 10000000.')
      .optional(),
    maxDurationMs: z
      .number()
      .int('budget.maxDurationMs must be a whole number.')
      .min(1, 'budget.maxDurationMs must be at least 1.')
      .max(3_600_000, 'budget.maxDurationMs can be at most 3600000 (one hour).')
      .optional(),
  })
  .strict()
  .optional();

// A webhook registered with a job: the receiver URL and the secret
// deliveries are signed with. The URL is checked against the address
// policy before the job is created; the secret is never served back.
const webhookField = z
  .object({
    url: urlField,
    secret: z
      .string()
      .min(8, 'The webhook secret must be at least 8 characters. Choose a longer one.')
      .max(512, 'The webhook secret is longer than 512 characters. Shorten it.'),
  })
  .strict()
  .optional();

const crawlRequest = z
  .object({
    url: urlField,
    // Checked against the operator's PAGEGLEAN_CRAWL_MAX_PAGES cap in
    // the handler, so the message can name the cap that applies.
    maxPages: z
      .number()
      .int('maxPages must be a whole number.')
      .min(1, 'maxPages must be at least 1.')
      .max(100_000, 'maxPages can be at most 100000.')
      .default(10),
    maxDepth: z
      .number()
      .int('maxDepth must be a whole number.')
      .min(0, 'maxDepth can be 0 at the lowest, which crawls only the seed page.')
      .max(10, 'maxDepth can be at most 10.')
      .default(2),
    includePatterns: z
      .array(z.string().max(200, 'A pattern is longer than 200 characters. Shorten it.'))
      .max(10, 'At most 10 include patterns are accepted.')
      .default([]),
    excludePatterns: z
      .array(z.string().max(200, 'A pattern is longer than 200 characters. Shorten it.'))
      .max(10, 'At most 10 exclude patterns are accepted.')
      .default([]),
    allowExternalLinks: z.boolean().default(false),
    goal: z
      .string()
      .min(1, 'The goal field is empty. Describe in plain words what the crawl is looking for.')
      .max(300, 'The goal is longer than 300 characters. Shorten it.')
      .optional(),
    stopWhenScoreBelow: z
      .number()
      .min(0, 'stopWhenScoreBelow can be 0 at the lowest.')
      .max(1, 'stopWhenScoreBelow can be 1 at the highest.')
      .optional(),
    autoTag: z.boolean().default(false),
    strategy: z.enum(['bfs', 'dfs', 'best-first', 'adaptive']).optional(),
    concurrency: z
      .number()
      .int('concurrency must be a whole number.')
      .min(1, 'concurrency must be at least 1.')
      .max(32, 'concurrency can be at most 32.')
      .optional(),
    perDomainConcurrency: z
      .number()
      .int('perDomainConcurrency must be a whole number.')
      .min(1, 'perDomainConcurrency must be at least 1.')
      .max(32, 'perDomainConcurrency can be at most 32.')
      .optional(),
    crawlDelayMs: z
      .number()
      .int('crawlDelayMs must be a whole number.')
      .min(0, 'crawlDelayMs cannot be negative.')
      .max(60_000, 'crawlDelayMs can be at most 60000 (one minute).')
      .optional(),
    pathBudgets: z
      .array(
        z
          .object({
            pattern: z
              .string()
              .min(1, 'A path budget pattern is empty. Send a glob like */blog/*.')
              .max(200, 'A path budget pattern is longer than 200 characters. Shorten it.'),
            maxPages: z
              .number()
              .int('A path budget maxPages must be a whole number.')
              .min(0, 'A path budget maxPages cannot be negative.')
              .max(100_000, 'A path budget maxPages can be at most 100000.'),
          })
          .strict(),
      )
      .max(20, 'At most 20 path budgets are accepted.')
      .optional(),
    allowSubdomains: z.boolean().optional(),
    allowedDomains: z
      .array(
        z
          .string()
          .min(1, 'An allowed domain is empty. Send a host name like example.com.')
          .max(253, 'An allowed domain is longer than a host name can be.')
          .regex(
            /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/,
            'An allowed domain must be a host name like example.com, without a scheme or path.',
          ),
      )
      .max(20, 'At most 20 allowed domains are accepted.')
      .optional(),
    useSitemap: z.boolean().optional(),
    sitemapOnly: z.boolean().optional(),
    seedFromCommonPaths: z.boolean().optional(),
    maxDiscovered: z
      .number()
      .int('maxDiscovered must be a whole number.')
      .min(1, 'maxDiscovered must be at least 1.')
      .max(1_000_000, 'maxDiscovered can be at most 1000000.')
      .optional(),
    budget: budgetField,
    webhook: webhookField,
  })
  .strict()
  .superRefine((request, ctx) => {
    if (request.strategy === 'adaptive' && !request.goal) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'The adaptive strategy needs a goal to judge relevance against. Send a goal, or choose bfs, dfs or best-first.',
      });
    }
    if (
      request.concurrency !== undefined &&
      request.perDomainConcurrency !== undefined &&
      request.perDomainConcurrency > request.concurrency
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'perDomainConcurrency cannot be larger than concurrency. Raise concurrency or lower perDomainConcurrency.',
      });
    }
  });

const batchRequest = z
  .object({
    urls: z
      .array(urlField)
      .min(1, 'Send at least one URL in the urls list.')
      .max(500, 'A batch holds at most 500 URLs. Split a longer list into several batches.'),
    budget: budgetField,
    webhook: webhookField,
  })
  .strict();

export interface JobRoutesDeps {
  config: AppConfig;
  service: ScrapeService;
  store: JobStore;
  runner: JobRunner;
  limiter: Limiter;
  webhooks: WebhookService;
}

// The runnable body for a job, rebuilt from its saved request. Used
// for the first run, for resume after a pause, and for resuming
// after a restart, so all three run exactly the same work.
export function jobBody(
  deps: Pick<JobRoutesDeps, 'config' | 'service' | 'store'>,
  job: Job,
): ((job: Job) => Promise<void>) | null {
  const checkpoint = () => deps.store.touch();
  if (job.request?.kind === 'crawl') {
    const { url, options } = job.request;
    return async (running) => {
      await runCrawl(
        running,
        deps.service,
        deps.config,
        url,
        options as unknown as CrawlOptions,
        checkpoint,
      );
    };
  }
  if (job.request?.kind === 'batch') {
    const { urls, budget } = job.request;
    return async (running) => {
      await runBatch(running, deps.service, urls, budget, checkpoint);
    };
  }
  return null;
}

// Called once at startup: jobs a restart left queued or running are
// submitted again from their saved frontier or batch position,
// paused jobs stay paused until their caller resumes them, and jobs
// with no saved request are marked failed rather than left running
// for ever. Returns how many jobs were resumed.
export function resumePersistedJobs(deps: JobRoutesDeps): number {
  const { store, runner } = deps;
  for (const job of store.strandedJobs()) {
    job.status = 'failed';
    job.finishedAt = Date.now();
    job.note =
      'The server restarted while this job was unfinished and no saved request was kept for it, so it could not resume. Start it again.';
  }
  let resumed = 0;
  for (const job of store.resumableJobs()) {
    if (job.status === 'paused' || job.pauseRequested) {
      job.status = 'paused';
      continue;
    }
    const body = jobBody(deps, job);
    if (!body) continue;
    job.status = 'queued';
    job.resumedCount = (job.resumedCount ?? 0) + 1;
    if (runner.submit(job, body)) {
      resumed += 1;
      logEvent('info', 'job_resumed', { kind: job.kind, jobId: job.id });
    } else {
      job.status = 'paused';
      job.note =
        'The server restarted and too many jobs were already running to resume this one at once. Resume it when a slot is free.';
    }
  }
  store.touch();
  return resumed;
}

function jobNotFound(response: Response, kind: JobKind): void {
  sendError(
    response,
    404,
    'JOB_NOT_FOUND',
    `No ${kind} job with that ID exists. Job IDs are returned when a job is created, and finished jobs are kept for a limited time after they end.`,
  );
}

export function registerJobRoutes(app: Express, deps: JobRoutesDeps): void {
  const { config, service, store, runner, limiter, webhooks } = deps;

  // The job list across both kinds, newest first: what the
  // playground's Jobs view reads. Summaries only; a job's pages are
  // read through its own results endpoint.
  app.get('/api/jobs', (_request: Request, response: Response) => {
    const caller = callerOf(response);
    const jobs = store
      .list()
      .filter((job) => visibleToCaller(caller, job.ownerKeyId))
      .map(summarizeJob);
    response.json({ jobs, count: jobs.length });
  });
  app.all('/api/jobs', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET', 'Read it to list the crawl and batch jobs on this server.'),
  );

  const startJob = (
    kind: JobKind,
    request: Request,
    response: Response,
    seedUrl: string | undefined,
    jobRequest: JobRequest,
    webhook?: WebhookConfig,
  ): void => {
    const job = store.create(kind, seedUrl, {
      webhook,
      ownerKeyId: callerOf(response).keyId,
      request: jobRequest,
    });
    const body = jobBody(deps, job);
    if (!body || !runner.submit(job, body)) {
      job.status = 'failed';
      job.finishedAt = Date.now();
      job.note = 'The job was not started because too many jobs were already running or waiting.';
      store.touch();
      logEvent('warn', 'job_queue_full', {
        requestId: requestIdOf(response),
        kind,
        source: sourceKey(request),
      });
      sendError(
        response,
        429,
        'TOO_MANY_JOBS',
        'Too many jobs are already running or waiting. Wait for one to finish and try again.',
      );
      return;
    }
    logEvent('info', 'job_started', { requestId: requestIdOf(response), kind, jobId: job.id });
    response.status(202).json({ id: job.id, kind: job.kind, status: job.status });
  };

  app.post('/api/crawl', async (request: Request, response: Response, next: NextFunction) => {
    try {
      if (!rateLimitOrReply(limiter, request, response)) return;
      const parsed = crawlRequest.safeParse(request.body);
      if (!parsed.success) {
        throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
      }
      const { url, webhook, ...rest } = parsed.data;
      const options: CrawlOptions = rest;
      try {
        new URL(url);
      } catch {
        throw new ScrapeError(
          'INVALID_URL',
          'That does not parse as a URL. Send a full web address, for example https://example.com/.',
        );
      }
      if (options.maxPages > config.crawlMaxPages) {
        throw new ScrapeError(
          'INVALID_REQUEST',
          `maxPages can be at most ${config.crawlMaxPages} on this server (PAGEGLEAN_CRAWL_MAX_PAGES). Lower maxPages, or ask the operator to raise the cap.`,
        );
      }
      if (options.maxDiscovered !== undefined && options.maxDiscovered > config.crawlMaxDiscovered) {
        throw new ScrapeError(
          'INVALID_REQUEST',
          `maxDiscovered can be at most ${config.crawlMaxDiscovered} on this server (PAGEGLEAN_CRAWL_MAX_DISCOVERED). Lower maxDiscovered, or ask the operator to raise the cap.`,
        );
      }
      if (webhook) await webhooks.assertRegistrable(webhook.url);
      startJob(
        'crawl',
        request,
        response,
        url,
        { kind: 'crawl', url, options: options as unknown as Record<string, unknown> },
        webhook,
      );
    } catch (error) {
      next(error);
    }
  });
  app.all('/api/crawl', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', 'Send a JSON body with a url field to start a crawl.'),
  );

  app.post('/api/batch', async (request: Request, response: Response, next: NextFunction) => {
    try {
      if (!rateLimitOrReply(limiter, request, response)) return;
      const parsed = batchRequest.safeParse(request.body);
      if (!parsed.success) {
        throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
      }
      const { urls, budget, webhook } = parsed.data;
      if (webhook) await webhooks.assertRegistrable(webhook.url);
      startJob(
        'batch',
        request,
        response,
        urls[0],
        { kind: 'batch', urls, ...(budget ? { budget } : {}) },
        webhook,
      );
    } catch (error) {
      next(error);
    }
  });
  app.all('/api/batch', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', 'Send a JSON body with a urls list to start a batch.'),
  );

  for (const kind of ['crawl', 'batch'] as const) {
    app.get(`/api/${kind}/:id`, (request: Request, response: Response) => {
      const job = store.get(String(request.params.id ?? ''), kind);
      if (!job || !visibleToCaller(callerOf(response), job.ownerKeyId)) {
        jobNotFound(response, kind);
        return;
      }
      response.json(summarizeJob(job));
    });
    app.get(`/api/${kind}/:id/results`, (request: Request, response: Response) => {
      const job = store.get(String(request.params.id ?? ''), kind);
      if (!job || !visibleToCaller(callerOf(response), job.ownerKeyId)) {
        jobNotFound(response, kind);
        return;
      }
      response.json({
        id: job.id,
        kind: job.kind,
        status: job.status,
        pages: job.pages,
        failures: job.failures,
        ...(job.note ? { note: job.note } : {}),
        ...(job.budgetReached ? { budgetReached: job.budgetReached } : {}),
        ...(job.tokensSpent !== undefined ? { tokensSpent: job.tokensSpent } : {}),
        ...(job.webhook ? { webhook: { url: job.webhook.url } } : {}),
        ...(job.deliveries.length > 0 ? { deliveries: job.deliveries } : {}),
      });
    });
    // Streams the job's results as newline delimited JSON while it
    // runs: one line per finished page or failure, in the order they
    // completed, and a final summary line when the job ends. The
    // connection is the subscription; when the caller goes away the
    // polling stops with it.
    app.get(`/api/${kind}/:id/stream`, (request: Request, response: Response) => {
      const job = store.get(String(request.params.id ?? ''), kind);
      if (!job || !visibleToCaller(callerOf(response), job.ownerKeyId)) {
        jobNotFound(response, kind);
        return;
      }
      response.status(200);
      response.setHeader('Content-Type', 'application/x-ndjson');
      response.setHeader('Cache-Control', 'no-store');
      response.flushHeaders();
      let sentPages = 0;
      let sentFailures = 0;
      let closed = false;
      const timer = setInterval(() => {
        if (closed) return;
        while (sentPages < job.pages.length) {
          const page = job.pages[sentPages];
          sentPages += 1;
          response.write(`${JSON.stringify({ type: 'page', page })}\n`);
        }
        while (sentFailures < job.failures.length) {
          const failure = job.failures[sentFailures];
          sentFailures += 1;
          response.write(`${JSON.stringify({ type: 'failure', failure })}\n`);
        }
        if (
          job.status === 'done' ||
          job.status === 'failed' ||
          job.status === 'cancelled' ||
          job.status === 'paused'
        ) {
          response.write(`${JSON.stringify({ type: 'summary', summary: summarizeJob(job) })}\n`);
          clearInterval(timer);
          response.end();
        }
      }, 100);
      timer.unref();
      request.on('close', () => {
        closed = true;
        clearInterval(timer);
      });
    });
    app.delete(`/api/${kind}/:id`, (request: Request, response: Response) => {
      const job = store.get(String(request.params.id ?? ''), kind);
      if (!job || !visibleToCaller(callerOf(response), job.ownerKeyId)) {
        jobNotFound(response, kind);
        return;
      }
      const wasPaused = job.status === 'paused';
      store.requestCancel(job.id, kind);
      logEvent('info', 'job_cancel_requested', {
        requestId: requestIdOf(response),
        kind,
        jobId: job.id,
      });
      // Cancelling a paused job finishes it on the spot, with no
      // runner involved, so its webhook is fired from here.
      if (wasPaused && job.status === 'cancelled' && job.webhook) {
        void webhooks
          .deliver(job.webhook, 'job.completed', { job: summarizeJob(job) })
          .then((delivery) => {
            job.deliveries.push(delivery);
            store.touch();
          })
          .catch(() => undefined);
      }
      response.json(summarizeJob(job));
    });
    app.post(`/api/${kind}/:id/pause`, (request: Request, response: Response) => {
      const job = store.get(String(request.params.id ?? ''), kind);
      if (!job || !visibleToCaller(callerOf(response), job.ownerKeyId)) {
        jobNotFound(response, kind);
        return;
      }
      if (!store.requestPause(job.id, kind)) {
        sendError(
          response,
          409,
          'JOB_NOT_PAUSABLE',
          `This ${kind} job is ${job.status}, so it cannot be paused. Only a queued or running job can pause.`,
        );
        return;
      }
      logEvent('info', 'job_pause_requested', {
        requestId: requestIdOf(response),
        kind,
        jobId: job.id,
      });
      response.json(summarizeJob(job));
    });
    app.post(`/api/${kind}/:id/resume`, (request: Request, response: Response) => {
      const job = store.get(String(request.params.id ?? ''), kind);
      if (!job || !visibleToCaller(callerOf(response), job.ownerKeyId)) {
        jobNotFound(response, kind);
        return;
      }
      if (job.status !== 'paused') {
        sendError(
          response,
          409,
          'JOB_NOT_PAUSED',
          `This ${kind} job is ${job.status}, so it cannot be resumed. Only a paused job can resume.`,
        );
        return;
      }
      const body = jobBody(deps, job);
      if (!body) {
        sendError(
          response,
          409,
          'JOB_NOT_RESUMABLE',
          'No saved request was kept for this job, so it cannot resume. Start it again.',
        );
        return;
      }
      job.pauseRequested = false;
      job.status = 'queued';
      job.resumedCount = (job.resumedCount ?? 0) + 1;
      if (job.note && job.note.includes('paused')) delete job.note;
      if (!runner.submit(job, body)) {
        job.status = 'paused';
        job.pauseRequested = true;
        job.note =
          'Too many jobs are already running or waiting to resume this one. Resume it when a slot is free.';
        store.touch();
        sendError(
          response,
          429,
          'TOO_MANY_JOBS',
          'Too many jobs are already running or waiting. Wait for one to finish and try again.',
        );
        return;
      }
      store.touch();
      logEvent('info', 'job_resumed', { requestId: requestIdOf(response), kind, jobId: job.id });
      response.json(summarizeJob(job));
    });
    app.all(`/api/${kind}/:id/pause`, (request: Request, response: Response) =>
      methodNotAllowed(request, response, 'POST', ''),
    );
    app.all(`/api/${kind}/:id/resume`, (request: Request, response: Response) =>
      methodNotAllowed(request, response, 'POST', ''),
    );
    app.all(`/api/${kind}/:id/stream`, (request: Request, response: Response) =>
      methodNotAllowed(request, response, 'GET', ''),
    );
    app.all(`/api/${kind}/:id`, (request: Request, response: Response) =>
      methodNotAllowed(request, response, 'GET, DELETE', ''),
    );
    app.all(`/api/${kind}/:id/results`, (request: Request, response: Response) =>
      methodNotAllowed(request, response, 'GET', ''),
    );
  }

  // A standalone scraper script repeating this crawl without
  // PageGlean: plain Node fetch, the same seed, limits, patterns and
  // strategy, and no key or webhook secret in it.
  app.get('/api/crawl/:id/script', (request: Request, response: Response) => {
    const job = store.get(String(request.params.id ?? ''), 'crawl');
    if (!job || !visibleToCaller(callerOf(response), job.ownerKeyId)) {
      jobNotFound(response, 'crawl');
      return;
    }
    if (job.request?.kind !== 'crawl') {
      sendError(
        response,
        409,
        'JOB_NOT_RESUMABLE',
        'No saved request was kept for this crawl, so no script can be generated from it. Start the crawl again and export its script.',
      );
      return;
    }
    const script = generateScraperScript({
      url: job.request.url,
      options: job.request.options as unknown as CrawlOptions,
    });
    response
      .status(200)
      .setHeader('Content-Type', 'text/javascript; charset=utf-8')
      .setHeader('Content-Disposition', 'attachment; filename="pageglean-crawl.mjs"')
      .send(script);
  });
  app.all('/api/crawl/:id/script', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET', ''),
  );
}
