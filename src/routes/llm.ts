import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { schemaFromExample } from '../extract/fromExample.js';
import { inferSchemaFromHtml } from '../extract/infer.js';
import { ExtractService } from '../extract/service.js';
import { parseExtractionSchema } from '../extract/schema.js';
import { ScrapeError } from '../guard/errors.js';
import { callerOf, visibleToCaller } from '../keys/auth.js';
import { AskService } from '../llm/ask.js';
import { MODEL_NOT_CONFIGURED_MESSAGE, llmConfigured } from '../llm/client.js';
import { groupEntities, type EntityInput } from '../llm/entities.js';
import { refineInferredSchema } from '../llm/schemas.js';
import type { ScrapeService } from '../scrape/service.js';
import type { JobStore } from '../jobs/store.js';
import type { SnapshotStore } from '../snapshots/store.js';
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

// The language model endpoints: schema inference, ask-a-crawl and
// entity clean-up. Each one has a deterministic route that works
// with no provider configured; the provider route, when the operator
// configured one, is recorded in the response as schemaSource or
// answerSource, never silently mixed in.

const urlField = z
  .string()
  .min(1, 'The url field is empty. Send a full web address.')
  .max(4096, 'The url is longer than 4096 characters. Send a shorter address.');

// An optional per-request model name: the playground's Settings
// choice, or any API caller's. It is only a name sent to the
// operator's own configured endpoint; the server's key never moves.
const modelField = z
  .string()
  .min(1, 'The model field is empty. Name a model or leave the field out.')
  .max(200, 'The model name is longer than 200 characters. Shorten it.')
  .optional();

const inferRequest = z
  .object({
    url: urlField.optional(),
    snapshotId: z.string().min(1, 'The snapshotId field is empty.').optional(),
    // Raw HTML to infer from, or one example record to read a schema
    // off. Exactly one input of the four.
    html: z.string().min(1, 'The html field is empty.').max(10 * 1024 * 1024).optional(),
    example: z.unknown().optional(),
    model: modelField,
  })
  .strict();

const askRequest = z
  .object({
    question: z
      .string()
      .min(1, 'The question field is empty. Ask a question in words.')
      .max(1000, 'The question is longer than 1000 characters. Shorten it.'),
    crawlJobId: z.string().min(1, 'The crawlJobId field is empty.').optional(),
    snapshotIds: z
      .array(z.string().min(1, 'A snapshot ID is empty.'))
      .min(1, 'Send at least one snapshot ID.')
      .max(50, 'At most 50 snapshots can be asked about at once.')
      .optional(),
    model: modelField,
  })
  .strict();

const entityExtraction = z
  .object({
    url: urlField.optional(),
    data: z.record(z.string(), z.unknown()),
  })
  .strict();

const entitiesRequest = z
  .object({
    extractions: z
      .array(entityExtraction)
      .min(1, 'Send at least one extraction result.')
      .max(200, 'At most 200 extraction results can be cleaned up at once.')
      .optional(),
    crawlJobId: z.string().min(1, 'The crawlJobId field is empty.').optional(),
    schema: z.unknown().optional(),
  })
  .strict();

export interface LlmRoutesDeps {
  config: AppConfig;
  scrapeService: ScrapeService;
  extractService: ExtractService;
  snapshots: SnapshotStore | null;
  jobStore: JobStore;
  limiter: Limiter;
  gate: ConcurrencyGate;
}

export function registerLlmRoutes(app: Express, deps: LlmRoutesDeps): void {
  const { config, scrapeService, extractService, snapshots, jobStore, limiter, gate } = deps;
  const askService = new AskService(config, jobStore, snapshots);

  const gated = async (
    request: Request,
    response: Response,
    work: () => Promise<void>,
  ): Promise<void> => {
    if (!rateLimitOrReply(limiter, request, response)) return;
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

  app.post('/api/infer-schema', async (request: Request, response: Response, next) => {
    try {
      await gated(request, response, async () => {
        const parsed = inferRequest.safeParse(request.body);
        if (!parsed.success) {
          throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
        }
        const { url, snapshotId, html: rawHtml, example, model } = parsed.data;
        const inputs = [url, snapshotId, rawHtml, example].filter((value) => value !== undefined);
        if (inputs.length !== 1) {
          throw new ScrapeError(
            'INVALID_REQUEST',
            'Send exactly one of url (infer from a live page), snapshotId (infer from a stored snapshot), html (infer from raw HTML) or example (read a schema off one example record).',
          );
        }
        if (example !== undefined) {
          // The example route is deterministic and needs no page and
          // no model: the schema is read off the record itself.
          const schema = schemaFromExample(example);
          response.json({ schema, schemaSource: 'deterministic', warnings: [] });
          return;
        }
        if (model !== undefined && !llmConfigured(config)) {
          throw new ScrapeError('MODEL_NOT_CONFIGURED', MODEL_NOT_CONFIGURED_MESSAGE);
        }
        let html: string;
        let title: string | null;
        let source: Record<string, string>;
        if (rawHtml !== undefined) {
          html = rawHtml;
          const titleMatch = /<title[^>]*>([^<]*)<\/title>/i.exec(rawHtml);
          title = titleMatch ? (titleMatch[1] as string).trim() || null : null;
          source = { source: 'raw-html' };
        } else if (url) {
          const internal = await scrapeService.scrapeInternal(url, {
            ownerKeyId: callerOf(response).keyId,
          });
          html = internal.html;
          title = internal.result.title;
          source = { url, finalUrl: internal.result.finalUrl };
        } else {
          if (!snapshots) {
            throw new ScrapeError(
              'SNAPSHOTS_DISABLED',
              'The snapshot archive is turned off on this server (PAGEGLEAN_SNAPSHOTS=0), so there is no snapshot to infer from.',
              404,
            );
          }
          const stored = await snapshots.get(snapshotId as string);
          if (!stored || !visibleToCaller(callerOf(response), stored.meta.ownerKeyId)) {
            throw new ScrapeError(
              'SNAPSHOT_NOT_FOUND',
              'No snapshot with that ID is stored. List the stored snapshots with GET /api/snapshots.',
              404,
            );
          }
          html = stored.html;
          title = null;
          source = { snapshotId: stored.meta.id, url: stored.meta.url };
        }
        const deterministic = inferSchemaFromHtml(html);
        if (!deterministic) {
          throw new ScrapeError(
            'NO_STRUCTURED_DATA',
            'No structured data was found on the page to infer a schema from. Inference reads JSON-LD, microdata, definition lists and two-column tables, and this page has none of them. Write the schema by hand, or build one in the playground.',
          );
        }
        const built = await refineInferredSchema(config, deterministic, title, model);
        logEvent('info', 'schema_inferred', {
          requestId: requestIdOf(response),
          schemaSource: built.schemaSource,
        });
        response.json({
          ...source,
          schema: built.schema,
          schemaSource: built.schemaSource,
          warnings: built.warnings,
          ...(built.usage ? { usage: built.usage } : {}),
          ...(built.model ? { model: built.model } : {}),
        });
      });
    } catch (error) {
      next(error);
    }
  });
  app.all('/api/infer-schema', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', 'Send a JSON body with a url, snapshotId, html or example.'),
  );

  app.post('/api/ask', async (request: Request, response: Response, next) => {
    try {
      await gated(request, response, async () => {
        const parsed = askRequest.safeParse(request.body);
        if (!parsed.success) {
          throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
        }
        const { question, crawlJobId, snapshotIds, model } = parsed.data;
        if ((crawlJobId === undefined) === (snapshotIds === undefined)) {
          throw new ScrapeError(
            'INVALID_REQUEST',
            'Send exactly one of crawlJobId (answer from a finished job) or snapshotIds (answer from stored snapshots).',
          );
        }
        if (model !== undefined && !llmConfigured(config)) {
          throw new ScrapeError('MODEL_NOT_CONFIGURED', MODEL_NOT_CONFIGURED_MESSAGE);
        }
        const caller = callerOf(response);
        if (crawlJobId !== undefined) {
          const job = jobStore.get(crawlJobId);
          if (!job || !visibleToCaller(caller, job.ownerKeyId)) {
            throw new ScrapeError(
              'JOB_NOT_FOUND',
              'No job with that ID exists. Job IDs are returned when a crawl or batch is created, and finished jobs are kept for a limited time after they end.',
              404,
            );
          }
        } else if (snapshots) {
          for (const id of snapshotIds as string[]) {
            const stored = await snapshots.get(id);
            if (stored && !visibleToCaller(caller, stored.meta.ownerKeyId)) {
              throw new ScrapeError(
                'SNAPSHOT_NOT_FOUND',
                'No snapshot with that ID is stored. List the stored snapshots with GET /api/snapshots.',
                404,
              );
            }
          }
        }
        const sources = crawlJobId
          ? askService.sourcesFromJob(crawlJobId)
          : await askService.sourcesFromSnapshots(snapshotIds as string[]);
        const result = await askService.ask(question, sources, model);
        logEvent('info', 'ask_completed', {
          requestId: requestIdOf(response),
          answerSource: result.answerSource,
          passages: result.passages.length,
        });
        response.json(result);
      });
    } catch (error) {
      next(error);
    }
  });
  app.all('/api/ask', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', 'Send a JSON body with a question and a crawlJobId or snapshotIds.'),
  );

  app.post('/api/entities', async (request: Request, response: Response, next) => {
    try {
      await gated(request, response, async () => {
        const parsed = entitiesRequest.safeParse(request.body);
        if (!parsed.success) {
          throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
        }
        const { extractions, crawlJobId, schema: rawSchema } = parsed.data;
        if ((extractions === undefined) === (crawlJobId === undefined)) {
          throw new ScrapeError(
            'INVALID_REQUEST',
            'Send exactly one of extractions (extraction results to clean up) or crawlJobId with a schema (extract the job pages from their snapshots, then clean up).',
          );
        }
        let inputs: EntityInput[];
        if (extractions) {
          inputs = extractions;
        } else {
          if (rawSchema === undefined) {
            throw new ScrapeError(
              'INVALID_REQUEST',
              'Send a schema with crawlJobId: the job pages are extracted from their stored snapshots with it, and the extracted values are what gets cleaned up.',
            );
          }
          const schema = parseExtractionSchema(rawSchema);
          const job = jobStore.get(crawlJobId as string);
          if (!job || !visibleToCaller(callerOf(response), job.ownerKeyId)) {
            throw new ScrapeError(
              'JOB_NOT_FOUND',
              'No job with that ID exists. Job IDs are returned when a crawl or batch is created, and finished jobs are kept for a limited time after they end.',
              404,
            );
          }
          const withSnapshots = job.pages.filter((page) => page.snapshotId);
          if (withSnapshots.length === 0) {
            throw new ScrapeError(
              'NO_SNAPSHOTS',
              'That job has no pages with stored snapshots, so there is nothing to extract from. Snapshots are stored when the snapshot archive is on (PAGEGLEAN_SNAPSHOTS).',
            );
          }
          inputs = [];
          for (const page of withSnapshots) {
            const result = await extractService.extractFromSnapshot(page.snapshotId as string, schema);
            inputs.push({ url: page.finalUrl, data: result.data });
          }
        }
        const result = groupEntities(inputs);
        logEvent('info', 'entities_grouped', {
          requestId: requestIdOf(response),
          sources: result.sourcesUsed,
          fields: Object.keys(result.fields).length,
        });
        response.json(result);
      });
    } catch (error) {
      next(error);
    }
  });
  app.all('/api/entities', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', 'Send a JSON body with extractions, or a crawlJobId and a schema.'),
  );
}
