import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { extractFromHtml, isValidSelector } from '../extract/extract.js';
import { schemaFromExample } from '../extract/fromExample.js';
import { ExtractService } from '../extract/service.js';
import { RecipeStore, hostOfUrl, normaliseHost } from '../extract/recipes.js';
import { parseExtractionSchema, type ExtractionSchema } from '../extract/schema.js';
import { ScrapeError } from '../guard/errors.js';
import { callerOf, visibleToCaller } from '../keys/auth.js';
import { MODEL_NOT_CONFIGURED_MESSAGE, llmConfigured } from '../llm/client.js';
import { buildSchemaFromDescriptions } from '../llm/schemas.js';
import { browserActionsSchema } from '../render/actions.js';
import type { SnapshotStore } from '../snapshots/store.js';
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

// The extraction endpoints: structured extraction from a URL or a
// stored snapshot, cross-site comparison, and the recipe store's own
// endpoints. Extraction runs under the same inbound limits as a scrape.

const urlField = z
  .string()
  .min(1, 'The url field is empty. Send a full web address.')
  .max(4096, 'The url is longer than 4096 characters. Send a shorter address.');

const extractRequest = z
  .object({
    url: urlField.optional(),
    snapshotId: z.string().min(1, 'The snapshotId field is empty.').optional(),
    // Raw HTML the caller already holds, extracted without a fetch.
    // baseUrl is the address it came from, for relative links.
    html: z.string().min(1, 'The html field is empty.').max(10 * 1024 * 1024).optional(),
    baseUrl: urlField.optional(),
    schema: z.unknown().optional(),
    // One example record in the shape wanted back; a schema is read
    // off it. An alternative to schema and fields.
    example: z.unknown().optional(),
    // Plain-language field descriptions, as an alternative to a
    // schema: "the price", "whether it is in stock". A schema is
    // built from them before the extraction runs, and the response
    // records which route built it as schemaSource.
    fields: z
      .array(
        z
          .string()
          .min(1, 'A field description is empty. Describe the field in words.')
          .max(300, 'A field description is longer than 300 characters. Shorten it.'),
      )
      .min(1, 'Send at least one field description.')
      .max(50, 'At most 50 field descriptions are accepted.')
      .optional(),
    verifyVisually: z.boolean().optional(),
    format: z.enum(['citations']).optional(),
    includeEmbeddings: z.boolean().optional(),
    // 'deterministic' is the default and never calls a model for
    // values. 'llm-filled' is the explicit opt-in: missing fields are
    // offered to the configured model and marked llm-filled.
    mode: z.enum(['deterministic', 'llm-filled']).optional(),
    // A caller key for LLM-filled mode, sent only to the operator's
    // configured endpoint.
    llmApiKey: z.string().min(1).max(500).optional(),
    collectContacts: z.boolean().optional(),
    // An optional model name for the plain-language fields route:
    // the model the configured provider endpoint should use to build
    // the schema. Only a name; it is sent to the operator's own
    // endpoint with the server's key.
    model: z
      .string()
      .min(1, 'The model field is empty. Name a model or leave the field out.')
      .max(200, 'The model name is longer than 200 characters. Shorten it.')
      .optional(),
  })
  .strict();

const compareRequest = z
  .object({
    urls: z
      .array(urlField)
      .min(2, 'A comparison needs at least two URLs.')
      .max(10, 'A comparison takes at most 10 URLs. Split a longer list into two comparisons.'),
    schema: z.unknown().optional(),
    example: z.unknown().optional(),
    verifyVisually: z.boolean().optional(),
    format: z.enum(['citations']).optional(),
    mode: z.enum(['deterministic', 'llm-filled']).optional(),
    llmApiKey: z.string().min(1).max(500).optional(),
    collectContacts: z.boolean().optional(),
  })
  .strict();

const reextractRequest = z
  .object({
    schema: z.unknown().optional(),
    example: z.unknown().optional(),
    verifyVisually: z.boolean().optional(),
    format: z.enum(['citations']).optional(),
    includeEmbeddings: z.boolean().optional(),
    mode: z.enum(['deterministic', 'llm-filled']).optional(),
    llmApiKey: z.string().min(1).max(500).optional(),
    collectContacts: z.boolean().optional(),
  })
  .strict();

const recipeFields = z
  .record(
    z.string().min(1).max(200),
    z
      .string()
      .min(1, 'A recipe selector is empty. Send the CSS selector that finds the field.')
      .max(500, 'A recipe selector is longer than 500 characters. Shorten it.'),
  )
  .refine((fields) => Object.keys(fields).length >= 1 && Object.keys(fields).length <= 50, {
    message: 'A recipe holds between 1 and 50 field selectors.',
  });

const recipeRequest = z
  .object({
    url: urlField.optional(),
    host: z.string().min(1).max(253).optional(),
    fields: recipeFields.optional(),
    // Browser actions saved with the recipe: an extraction for the
    // host runs them before reading the page. Validated by the same
    // schema the scrape endpoint uses for its actions.
    actions: browserActionsSchema.optional(),
    derive: z
      .object({
        snapshotId: z.string().min(1, 'The derive snapshotId field is empty.'),
        schema: z.unknown().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export interface ExtractRoutesDeps {
  config: AppConfig;
  extractService: ExtractService;
  recipes: RecipeStore;
  snapshots: SnapshotStore | null;
  limiter: Limiter;
  gate: ConcurrencyGate;
  tiers: TierLimits;
}

export function registerExtractRoutes(app: Express, deps: ExtractRoutesDeps): void {
  const { config, extractService, recipes, snapshots, limiter, gate, tiers } = deps;

  // Runs one extraction under the concurrency gate, answering 429 when
  // the server is busy, and always releasing the slot.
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

  app.post('/api/extract', async (request: Request, response: Response, next) => {
    try {
      // The browser tier covers extractions from live pages, like
      // scrapes. Snapshot extractions fetch nothing and do not count.
      const source = sourceKey(request);
      const body = request.body as { url?: unknown } | undefined;
      if (typeof body?.url === 'string' && tiers.browser.exceeded(source)) {
        logEvent('warn', 'tier_browser_limited', {
          requestId: requestIdOf(response),
          path: request.path,
          source,
        });
        sendTooMany(
          response,
          tiers.browser.retryAfterSeconds(source),
          'This address has used its allowance of browser-rendered pages for the moment. Wait for the time in the Retry-After header and try again.',
        );
        return;
      }
      await gated(request, response, async () => {
        const parsed = extractRequest.safeParse(request.body);
        if (!parsed.success) {
          throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
        }
        const { url, snapshotId, html, baseUrl, verifyVisually, format, includeEmbeddings, fields, model, mode, llmApiKey, collectContacts } = parsed.data;
        const inputs = [url, snapshotId, html].filter((value) => value !== undefined);
        if (inputs.length !== 1) {
          throw new ScrapeError(
            'INVALID_REQUEST',
            'Send exactly one of url (extract from a live page), snapshotId (extract from a stored snapshot) or html (extract from raw HTML you already hold).',
          );
        }
        const schemaForms = [fields, parsed.data.schema, parsed.data.example].filter(
          (value) => value !== undefined,
        );
        if (schemaForms.length > 1) {
          throw new ScrapeError(
            'INVALID_REQUEST',
            'Send either a schema, plain-language fields, or an example record, not both.',
          );
        }
        if (model !== undefined && fields === undefined && mode !== 'llm-filled') {
          throw new ScrapeError(
            'INVALID_REQUEST',
            'The model field only applies when the fields are described in plain words or mode is llm-filled: it names the model that builds the schema or fills missing fields. Send fields or mode with it, or leave the model out.',
          );
        }
        if (mode === 'llm-filled' && !llmConfigured(config)) {
          throw new ScrapeError(
            'MODEL_NOT_CONFIGURED',
            'LLM-filled extraction was asked for, but no language model provider is configured on this server, so no field can be model-filled. Configure a provider (PAGEGLEAN_LLM_BASE_URL, PAGEGLEAN_LLM_API_KEY and PAGEGLEAN_LLM_MODEL, or PAGEGLEAN_LLM_PROVIDER=ollama), or use the default deterministic mode.',
            501,
          );
        }
        if (model !== undefined && !llmConfigured(config)) {
          throw new ScrapeError('MODEL_NOT_CONFIGURED', MODEL_NOT_CONFIGURED_MESSAGE);
        }
        let schema: ExtractionSchema;
        let schemaOptions: { schemaSource?: 'deterministic' | 'provider'; providerUsage?: { promptTokens: number; completionTokens: number; totalTokens: number }; modelUsed?: string } = {};
        let schemaWarnings: string[] = [];
        if (fields !== undefined) {
          const built = await buildSchemaFromDescriptions(config, fields, model);
          schema = built.schema;
          schemaOptions = {
            schemaSource: built.schemaSource,
            ...(built.usage ? { providerUsage: built.usage } : {}),
            ...(built.model ? { modelUsed: built.model } : {}),
          };
          schemaWarnings = built.warnings;
        } else if (parsed.data.example !== undefined) {
          schema = schemaFromExample(parsed.data.example);
        } else {
          schema = parseExtractionSchema(parsed.data.schema);
        }
        if (!url && snapshotId && snapshots) {
          const stored = await snapshots.get(snapshotId);
          if (!stored || !visibleToCaller(callerOf(response), stored.meta.ownerKeyId)) {
            throw new ScrapeError(
              'SNAPSHOT_NOT_FOUND',
              'No snapshot with that ID is stored. List the stored snapshots with GET /api/snapshots.',
              404,
            );
          }
        }
        const options = {
          verifyVisually,
          format,
          includeEmbeddings,
          mode,
          llmModel: mode === 'llm-filled' ? model : undefined,
          llmApiKey,
          collectContacts,
          ...schemaOptions,
          ownerKeyId: callerOf(response).keyId,
        };
        const result = url
          ? await extractService.extractFromUrl(url, schema, options)
          : html !== undefined
            ? await extractService.extractFromHtmlInput(html, schema, options, baseUrl ?? '')
            : await extractService.extractFromSnapshot(snapshotId as string, schema, options);
        if (schemaWarnings.length > 0) result.warnings.unshift(...schemaWarnings);
        if (url && result.engine === 'browser') tiers.browser.record(source);
        logEvent('info', 'extraction_completed', {
          requestId: requestIdOf(response),
          missing: result.missing.length,
        });
        response.json(result);
      });
    } catch (error) {
      next(error);
    }
  });
  app.all('/api/extract', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', 'Send a JSON body with a url, snapshotId or html, and a schema, fields or example.'),
  );

  app.post('/api/compare', async (request: Request, response: Response, next) => {
    try {
      await gated(request, response, async () => {
        const parsed = compareRequest.safeParse(request.body);
        if (!parsed.success) {
          throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
        }
        const schema =
          parsed.data.example !== undefined
            ? schemaFromExample(parsed.data.example)
            : parseExtractionSchema(parsed.data.schema);
        const result = await extractService.compare(parsed.data.urls, schema, {
          verifyVisually: parsed.data.verifyVisually,
          format: parsed.data.format,
          mode: parsed.data.mode,
          llmApiKey: parsed.data.llmApiKey,
          collectContacts: parsed.data.collectContacts,
          ownerKeyId: callerOf(response).keyId,
        });
        response.json(result);
      });
    } catch (error) {
      next(error);
    }
  });
  app.all('/api/compare', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', 'Send a JSON body with a urls list and a schema.'),
  );

  app.post('/api/snapshots/:id/reextract', async (request: Request, response: Response, next) => {
    try {
      await gated(request, response, async () => {
        const parsed = reextractRequest.safeParse(request.body);
        if (!parsed.success) {
          throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
        }
        const schema =
          parsed.data.example !== undefined
            ? schemaFromExample(parsed.data.example)
            : parseExtractionSchema(parsed.data.schema);
        if (snapshots) {
          const stored = await snapshots.get(String(request.params.id ?? ''));
          if (!stored || !visibleToCaller(callerOf(response), stored.meta.ownerKeyId)) {
            throw new ScrapeError(
              'SNAPSHOT_NOT_FOUND',
              'No snapshot with that ID is stored. List the stored snapshots with GET /api/snapshots.',
              404,
            );
          }
        }
        const result = await extractService.extractFromSnapshot(
          String(request.params.id ?? ''),
          schema,
          {
            verifyVisually: parsed.data.verifyVisually,
            format: parsed.data.format,
            includeEmbeddings: parsed.data.includeEmbeddings,
            mode: parsed.data.mode,
            llmApiKey: parsed.data.llmApiKey,
            collectContacts: parsed.data.collectContacts,
          },
        );
        response.json(result);
      });
    } catch (error) {
      next(error);
    }
  });
  app.all('/api/snapshots/:id/reextract', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', 'Send a JSON body with a schema.'),
  );

  app.post('/api/recipes', async (request: Request, response: Response, next) => {
    try {
      if (!rateLimitOrReply(limiter, request, response)) return;
      const parsed = recipeRequest.safeParse(request.body);
      if (!parsed.success) {
        throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
      }
      const { url, host, fields, derive, actions } = parsed.data;

      if (derive) {
        if (!snapshots) {
          throw new ScrapeError(
            'SNAPSHOTS_DISABLED',
            'The snapshot archive is turned off on this server (PAGEGLEAN_SNAPSHOTS=0), so there is no snapshot to derive a recipe from.',
            404,
          );
        }
        const stored = await snapshots.get(derive.snapshotId);
        if (!stored || !visibleToCaller(callerOf(response), stored.meta.ownerKeyId)) {
          throw new ScrapeError(
            'SNAPSHOT_NOT_FOUND',
            'No snapshot with that ID is stored. List the stored snapshots with GET /api/snapshots.',
            404,
          );
        }
        const schema = parseExtractionSchema(derive.schema);
        const outcome = await extractService.extractFromSnapshot(derive.snapshotId, schema);
        // The saved selectors come from a fresh engine run over the
        // stored page, so they are the selectors as the engine inferred
        // them, not ones a previous recipe may have supplied.
        const fresh = extractFromHtml(stored.html, schema);
        const derivedFields: Record<string, string> = { ...fresh.selectors };
        if (Object.keys(derivedFields).length === 0) {
          throw new ScrapeError(
            'INVALID_REQUEST',
            'That extraction found no field whose value came from one element, so there are no selectors to derive a recipe from. Save selectors directly with the fields form of this endpoint.',
          );
        }
        const recipeHost = hostOfUrl(stored.meta.url);
        if (!recipeHost) {
          throw new ScrapeError('INVALID_REQUEST', 'The snapshot URL has no usable host for a recipe.');
        }
        const recipe = await recipes.save(recipeHost, derivedFields);
        logEvent('info', 'recipe_saved', {
          requestId: requestIdOf(response),
          host: recipeHost,
          derived: true,
        });
        response.status(201).json({ recipe, derivedFromSnapshot: derive.snapshotId, outcome });
        return;
      }

      if (!fields) {
        throw new ScrapeError(
          'INVALID_REQUEST',
          'Send either fields (a map of field name to CSS selector) with a url or host, or a derive object naming a snapshot and a schema.',
        );
      }
      const recipeHost = host ? normaliseHost(host) : url ? hostOfUrl(url) : null;
      if (!recipeHost) {
        throw new ScrapeError(
          'INVALID_REQUEST',
          'Send a url to take the host from, or a host field holding a host name like shop.example.com.',
        );
      }
      for (const [field, selector] of Object.entries(fields)) {
        if (!isValidSelector(selector)) {
          throw new ScrapeError(
            'INVALID_REQUEST',
            `The selector for ${field} is not valid CSS: ${selector}. Fix the selector and send the recipe again.`,
          );
        }
      }
      const recipe = await recipes.save(recipeHost, fields, actions);
      logEvent('info', 'recipe_saved', { requestId: requestIdOf(response), host: recipeHost });
      response.status(201).json({ recipe });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/recipes', async (_request: Request, response: Response, next) => {
    try {
      const all = await recipes.list();
      response.json({ recipes: all, count: all.length });
    } catch (error) {
      next(error);
    }
  });

  const recipeByHost = async (request: Request, response: Response) => {
    const host = normaliseHost(decodeURIComponent(String(request.params.host ?? '')));
    if (!host) {
      sendError(response, 400, 'INVALID_REQUEST', 'That host is not a host name. Send a host like shop.example.com.');
      return null;
    }
    const recipe = await recipes.get(host);
    if (!recipe) {
      sendError(
        response,
        404,
        'RECIPE_NOT_FOUND',
        `No recipe is saved for ${host}. Save one with POST /api/recipes.`,
      );
      return null;
    }
    return recipe;
  };

  app.get('/api/recipes/:host', async (request: Request, response: Response, next) => {
    try {
      const recipe = await recipeByHost(request, response);
      if (recipe) response.json({ recipe });
    } catch (error) {
      next(error);
    }
  });

  app.delete('/api/recipes/:host', async (request: Request, response: Response, next) => {
    try {
      const host = normaliseHost(decodeURIComponent(String(request.params.host ?? '')));
      if (!host) {
        sendError(response, 400, 'INVALID_REQUEST', 'That host is not a host name. Send a host like shop.example.com.');
        return;
      }
      const removed = await recipes.remove(host);
      if (!removed) {
        sendError(response, 404, 'RECIPE_NOT_FOUND', `No recipe is saved for ${host}.`);
        return;
      }
      logEvent('info', 'recipe_deleted', { requestId: requestIdOf(response), host });
      response.json({ deleted: true, host });
    } catch (error) {
      next(error);
    }
  });

  app.all('/api/recipes', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET, POST', ''),
  );
  app.all('/api/recipes/:host', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET, DELETE', ''),
  );
}
