import type { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { runCrawl, type CrawlOptions } from '../crawl/crawler.js';
import { ScrapeError } from '../guard/errors.js';
import { JobRunner, JobStore, summarizeJob, type JobKind } from '../jobs/store.js';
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
// DELETE asks the job to stop. The two kinds share one set of handlers,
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
    maxPages: z
      .number()
      .int('maxPages must be a whole number.')
      .min(1, 'maxPages must be at least 1.')
      .max(100, 'maxPages can be at most 100. Split a bigger crawl into several jobs.')
      .default(10),
    maxDepth: z
      .number()
      .int('maxDepth must be a whole number.')
      .min(0, 'maxDepth can be 0 at the lowest, which crawls only the seed page.')
      .max(5, 'maxDepth can be at most 5.')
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
    budget: budgetField,
    webhook: webhookField,
  })
  .strict();

const batchRequest = z
  .object({
    urls: z
      .array(urlField)
      .min(1, 'Send at least one URL in the urls list.')
      .max(50, 'A batch holds at most 50 URLs. Split a longer list into several batches.'),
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
    body: Parameters<JobRunner['submit']>[1],
    webhook?: WebhookConfig,
  ): void => {
    const job = store.create(kind, seedUrl, {
      webhook,
      ownerKeyId: callerOf(response).keyId,
    });
    if (!runner.submit(job, body)) {
      job.status = 'failed';
      job.finishedAt = Date.now();
      job.note = 'The job was not started because too many jobs were already running or waiting.';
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
      if (webhook) await webhooks.assertRegistrable(webhook.url);
      startJob('crawl', request, response, url, async (job) => {
        await runCrawl(job, service, config, url, options);
      }, webhook);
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
      startJob('batch', request, response, urls[0], async (job) => {
        await runBatch(job, service, urls, budget);
      }, webhook);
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
        if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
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
      store.requestCancel(job.id, kind);
      logEvent('info', 'job_cancel_requested', {
        requestId: requestIdOf(response),
        kind,
        jobId: job.id,
      });
      response.json(summarizeJob(job));
    });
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
}
