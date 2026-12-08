import { VERSION } from '../config.js';

// The published OpenAPI document for the PageGlean API, served at
// GET /api/openapi.json. It is built from the operation table below,
// and a test compares the table against the routes the running app
// actually registers, so the document cannot quietly drift away from
// the API it describes. Paths use the OpenAPI {id} form; the app
// registers them as :id.

interface Operation {
  method: 'get' | 'post' | 'delete';
  path: string;
  summary: string;
  scope?: string;
  request?: Record<string, unknown>;
  requestDescription?: string;
  status?: number;
  response: string;
  parameters?: Array<Record<string, unknown>>;
}

const jsonBody = (schema: Record<string, unknown>, description?: string) => ({
  required: true,
  ...(description ? { description } : {}),
  content: { 'application/json': { schema } },
});

const objectSchema = (
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});

const stringField = { type: 'string' };
const urlField = { type: 'string', format: 'uri', maxLength: 4096 };
const errorResponse = { $ref: '#/components/schemas/Error' };

const idParameter = (name: string, description: string) => ({
  name,
  in: 'path',
  required: true,
  description,
  schema: { type: 'string' },
});

const webhookSchema = objectSchema(
  {
    url: urlField,
    secret: { type: 'string', minLength: 8, maxLength: 512 },
  },
  ['url', 'secret'],
);

const budgetSchema = objectSchema({
  maxTokens: { type: 'integer', minimum: 1, maximum: 10_000_000 },
  maxDurationMs: { type: 'integer', minimum: 1, maximum: 3_600_000 },
});

export const OPERATIONS: Operation[] = [
  {
    method: 'post',
    path: '/api/scrape',
    summary: 'Scrape one page into clean markdown.',
    scope: 'scrape',
    request: jsonBody(
      objectSchema(
        {
          url: urlField,
          actions: {
            type: 'array',
            items: { type: 'object' },
            description: 'Browser actions to run before the page is read.',
          },
          includeScreenshot: { type: 'boolean' },
          privacyMode: { type: 'boolean' },
          format: { type: 'string', enum: ['citations'] },
          includeEmbeddings: { type: 'boolean' },
          transcribeMedia: {
            type: 'boolean',
            description:
              'Transcribe the audio and video files the page embeds, up to the server cap, and append each transcript to the markdown under a heading naming the media address.',
          },
          includeHtml: {
            type: 'boolean',
            description:
              'Include the raw HTML in the result as html, cut at 1,000,000 characters with htmlTruncated set when cut.',
          },
        },
        ['url'],
      ),
    ),
    response: 'The scrape result: markdown, metadata, quality score, token receipt and warnings.',
  },
  {
    method: 'post',
    path: '/api/extract',
    summary: 'Extract structured data from a page or a stored snapshot against a schema.',
    scope: 'extract',
    request: jsonBody(
      objectSchema(
        {
          url: urlField,
          snapshotId: { type: 'string' },
          schema: { description: 'The extraction schema: field names and types.' },
          fields: {
            type: 'array',
            items: { type: 'string', maxLength: 300 },
            maxItems: 50,
            description:
              'Plain-language field descriptions, as an alternative to schema: "the price", "whether it is in stock". A schema is built from them first, and the response records which route built it as schemaSource.',
          },
          verifyVisually: { type: 'boolean' },
          format: { type: 'string', enum: ['citations'] },
          includeEmbeddings: { type: 'boolean' },
          model: {
            type: 'string',
            maxLength: 200,
            description:
              'The model the configured provider endpoint should use to build the schema from the plain-language fields. Only with fields. The response records the model that served as modelUsed.',
          },
        },
        [],
      ),
      'Send exactly one of url and snapshotId, and either a schema or plain-language fields.',
    ),
    response: 'The extracted data, where each field came from, and the fields not found.',
  },
  {
    method: 'post',
    path: '/api/infer-schema',
    summary: 'Infer an extraction schema from a page\u2019s structured data.',
    scope: 'extract',
    request: jsonBody(
      objectSchema(
        {
          url: urlField,
          snapshotId: { type: 'string' },
          model: {
            type: 'string',
            maxLength: 200,
            description:
              'The model the configured provider endpoint should use to refine the schema. The response records the model that served as model.',
          },
        },
        [],
      ),
      'Send exactly one of url and snapshotId.',
    ),
    response:
      'The inferred schema and schemaSource: deterministic when it came from the page\u2019s JSON-LD, microdata and labelled fields, provider when a configured language model refined it.',
  },
  {
    method: 'post',
    path: '/api/ask',
    summary: 'Answer a question from a finished crawl\u2019s pages or from stored snapshots, with citations.',
    scope: 'scrape',
    request: jsonBody(
      objectSchema(
        {
          question: { type: 'string', minLength: 1, maxLength: 1000 },
          crawlJobId: { type: 'string' },
          snapshotIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50 },
          model: {
            type: 'string',
            maxLength: 200,
            description:
              'The model the configured provider endpoint should use to write the answer. The response records the model that served as model.',
          },
        },
        ['question'],
      ),
      'Send exactly one of crawlJobId and snapshotIds.',
    ),
    response:
      'The answer and the passages it rests on, each with its source URL and snapshot ID. Without a configured language model the answer is the passages themselves and answerSource says extractive.',
  },
  {
    method: 'post',
    path: '/api/entities',
    summary: 'Group extraction values that name the same entity under one canonical spelling.',
    scope: 'extract',
    request: jsonBody(
      objectSchema(
        {
          extractions: {
            type: 'array',
            maxItems: 200,
            items: objectSchema({ url: urlField, data: { type: 'object' } }, ['data']),
          },
          crawlJobId: { type: 'string' },
          schema: { description: 'The extraction schema, required with crawlJobId.' },
        },
        [],
      ),
      'Send either extractions, or a crawlJobId with a schema: the job pages are extracted from their stored snapshots first.',
    ),
    response: 'One group per entity per field: the canonical spelling, its variants with counts, and the source URLs.',
  },
  {
    method: 'post',
    path: '/api/compare',
    summary: 'Run one extraction schema across several pages and compare the values.',
    scope: 'extract',
    request: jsonBody(
      objectSchema(
        {
          urls: { type: 'array', items: urlField, minItems: 2, maxItems: 10 },
          schema: { description: 'The extraction schema: field names and types.' },
          verifyVisually: { type: 'boolean' },
          format: { type: 'string', enum: ['citations'] },
        },
        ['urls', 'schema'],
      ),
    ),
    response: 'One column per page and one row per field.',
  },
  {
    method: 'post',
    path: '/api/crawl',
    summary: 'Start a crawl job from a seed page.',
    scope: 'crawl',
    request: jsonBody(
      objectSchema(
        {
          url: urlField,
          maxPages: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
          maxDepth: { type: 'integer', minimum: 0, maximum: 5, default: 2 },
          includePatterns: { type: 'array', items: { type: 'string' }, maxItems: 10 },
          excludePatterns: { type: 'array', items: { type: 'string' }, maxItems: 10 },
          allowExternalLinks: { type: 'boolean', default: false },
          goal: { type: 'string', maxLength: 300 },
          stopWhenScoreBelow: { type: 'number', minimum: 0, maximum: 1 },
          autoTag: {
            type: 'boolean',
            default: false,
            description:
              'When true, each page gets tags from its own most frequent meaningful words (the title weighs three, each heading two, the opening text one), recorded on the page and its snapshot metadata.',
          },
          budget: budgetSchema,
          webhook: webhookSchema,
        },
        ['url'],
      ),
    ),
    status: 202,
    response: 'The job ID and its starting status.',
  },
  {
    method: 'post',
    path: '/api/batch',
    summary: 'Start a batch job over a list of pages.',
    scope: 'batch',
    request: jsonBody(
      objectSchema(
        {
          urls: { type: 'array', items: urlField, minItems: 1, maxItems: 50 },
          budget: budgetSchema,
          webhook: webhookSchema,
        },
        ['urls'],
      ),
    ),
    status: 202,
    response: 'The job ID and its starting status.',
  },
  {
    method: 'post',
    path: '/api/map',
    summary: "List a site's URLs from its sitemap and a link walk, without scraping them.",
    scope: 'map',
    request: jsonBody(
      objectSchema(
        {
          url: urlField,
          limit: { type: 'integer', minimum: 1, maximum: 5000, default: 1000 },
        },
        ['url'],
      ),
    ),
    response: 'The URLs found and how many came from the sitemap and from the walk.',
  },
  {
    method: 'post',
    path: '/api/search',
    summary: 'Search the web and return the full scraped content of the results.',
    scope: 'search',
    request: jsonBody(
      objectSchema(
        {
          query: { type: 'string', minLength: 1, maxLength: 300 },
          limit: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
        },
        ['query'],
      ),
    ),
    response: 'The search results, each with its scraped markdown.',
  },
  {
    method: 'post',
    path: '/api/parse',
    summary: 'Parse an uploaded PDF, HTML or plain text file into markdown.',
    scope: 'parse',
    request: {
      required: true,
      description:
        'The file bytes as the request body, with the file Content-Type and an optional X-Filename header. The file is parsed in memory and never stored.',
      content: {
        'application/pdf': { schema: { type: 'string', format: 'binary' } },
        'text/html': { schema: { type: 'string', format: 'binary' } },
        'text/plain': { schema: { type: 'string', format: 'binary' } },
      },
    },
    response: 'The parsed markdown and the measurements behind it.',
  },
];

for (const kind of ['crawl', 'batch'] as const) {
  const scope = kind;
  OPERATIONS.push(
    {
      method: 'get',
      path: `/api/${kind}/{id}`,
      summary: `Read a ${kind} job's status and progress.`,
      scope,
      parameters: [idParameter('id', `The ${kind} job ID.`)],
      response: 'The job summary.',
    },
    {
      method: 'get',
      path: `/api/${kind}/{id}/results`,
      summary: `Read a ${kind} job's pages, failures and webhook deliveries.`,
      scope,
      parameters: [idParameter('id', `The ${kind} job ID.`)],
      response: 'The job results.',
    },
    {
      method: 'get',
      path: `/api/${kind}/{id}/stream`,
      summary: `Stream a ${kind} job's results as NDJSON while it runs.`,
      scope,
      parameters: [idParameter('id', `The ${kind} job ID.`)],
      response:
        'One JSON object per line: a page line per finished page, a failure line per failed page, and a final summary line. Content type application/x-ndjson.',
    },
    {
      method: 'delete',
      path: `/api/${kind}/{id}`,
      summary: `Ask a ${kind} job to stop.`,
      scope,
      parameters: [idParameter('id', `The ${kind} job ID.`)],
      response: 'The job summary after the stop was requested.',
    },
  );
}

OPERATIONS.push(
  {
    method: 'get',
    path: '/api/snapshots',
    summary: 'List the stored snapshots in the archive.',
    scope: 'scrape',
    parameters: [
      {
        name: 'limit',
        in: 'query',
        required: false,
        description: 'How many snapshots to list, from 1 to 500.',
        schema: { type: 'integer', minimum: 1, maximum: 500 },
      },
    ],
    response: 'The snapshot list with the archive size and its cap.',
  },
  {
    method: 'get',
    path: '/api/snapshots/{id}',
    summary: 'Read one stored snapshot and its markdown.',
    scope: 'scrape',
    parameters: [idParameter('id', 'The snapshot ID.')],
    response: 'The snapshot metadata and markdown.',
  },
  {
    method: 'get',
    path: '/api/snapshots/{id}/html',
    summary: "Download one stored snapshot's raw HTML as a file.",
    scope: 'scrape',
    parameters: [idParameter('id', 'The snapshot ID.')],
    response: 'The raw HTML as a download with a plain text content type, never rendered from this origin.',
  },
  {
    method: 'post',
    path: '/api/snapshots/{id}/reextract',
    summary: 'Run an extraction schema against a stored snapshot without fetching anything.',
    scope: 'extract',
    parameters: [idParameter('id', 'The snapshot ID.')],
    request: jsonBody(
      objectSchema(
        {
          schema: { description: 'The extraction schema: field names and types.' },
          verifyVisually: { type: 'boolean' },
          format: { type: 'string', enum: ['citations'] },
        },
        ['schema'],
      ),
    ),
    response: 'The extracted data and where each field came from.',
  },
  {
    method: 'post',
    path: '/api/recipes',
    summary: 'Save a per-site extraction recipe, or derive one from a snapshot extraction.',
    scope: 'extract',
    request: jsonBody(
      objectSchema({
        url: urlField,
        host: { type: 'string', maxLength: 253 },
        fields: {
          type: 'object',
          description: 'A map of field name to CSS selector.',
          additionalProperties: { type: 'string' },
        },
        actions: {
          type: 'array',
          items: { type: 'object' },
          description:
            'Browser actions saved with the recipe; an extraction for the host runs them before the page is read.',
        },
        derive: objectSchema(
          {
            snapshotId: { type: 'string' },
            schema: { description: 'The extraction schema: field names and types.' },
          },
          ['snapshotId', 'schema'],
        ),
      }),
    ),
    status: 201,
    response: 'The saved recipe.',
  },
  {
    method: 'post',
    path: '/api/export/quarry',
    summary:
      'Turn a finished job\u2019s pages or stored snapshots into Quarry page records (url, source, title, headings, text) as JSON Lines.',
    scope: 'scrape',
    request: jsonBody(
      objectSchema({
        jobId: { type: 'string' },
        snapshotIds: { type: 'array', items: { type: 'string' }, maxItems: 100 },
      }),
      'Send exactly one of jobId or snapshotIds.',
    ),
    response:
      'The records and the same records as one JSON Lines string. When PAGEGLEAN_QUARRY_PAGES_PATH is set, the records are also appended to that file and the response reports how many were appended and how many were skipped as duplicates.',
  },
  {
    method: 'post',
    path: '/api/pick/preview',
    summary:
      'Fetch a page through the guarded pipeline and return an inert, script-stripped rendering for the playground page-pick mode.',
    scope: 'extract',
    request: jsonBody(objectSchema({ url: urlField }, ['url'])),
    response:
      'The page address it landed on, its title, and the pickable HTML: scripts, handlers and subresource loads removed.',
  },
  {
    method: 'get',
    path: '/api/recipes',
    summary: 'List the saved recipes.',
    scope: 'extract',
    response: 'The recipes and their count.',
  },
  {
    method: 'get',
    path: '/api/recipes/{host}',
    summary: 'Read the recipe saved for one host.',
    scope: 'extract',
    parameters: [idParameter('host', 'The host name the recipe is saved under.')],
    response: 'The recipe.',
  },
  {
    method: 'delete',
    path: '/api/recipes/{host}',
    summary: 'Delete the recipe saved for one host.',
    scope: 'extract',
    parameters: [idParameter('host', 'The host name the recipe is saved under.')],
    response: 'Confirmation of the deletion.',
  },
  {
    method: 'post',
    path: '/api/monitors',
    summary: 'Create a monitor that watches one page for changes.',
    scope: 'scrape',
    request: jsonBody(
      objectSchema(
        {
          url: urlField,
          intervalMs: { type: 'integer', minimum: 60_000, maximum: 604_800_000 },
          webhook: webhookSchema,
        },
        ['url', 'intervalMs'],
      ),
    ),
    status: 201,
    response: 'The created monitor. Its webhook is shown by URL only; the secret is never served back.',
  },
  {
    method: 'get',
    path: '/api/monitors',
    summary: 'List the monitors.',
    scope: 'scrape',
    response: 'The monitors and their count.',
  },
  {
    method: 'get',
    path: '/api/monitors/{id}',
    summary: 'Read one monitor, including its webhook delivery records.',
    scope: 'scrape',
    parameters: [idParameter('id', 'The monitor ID.')],
    response: 'The monitor.',
  },
  {
    method: 'get',
    path: '/api/monitors/{id}/changes',
    summary: "List one monitor's change records.",
    scope: 'scrape',
    parameters: [idParameter('id', 'The monitor ID.')],
    response: 'The change records and their count.',
  },
  {
    method: 'post',
    path: '/api/monitors/{id}/check',
    summary: 'Run one check of a monitor now.',
    scope: 'scrape',
    parameters: [idParameter('id', 'The monitor ID.')],
    response: 'The change record for this check.',
  },
  {
    method: 'delete',
    path: '/api/monitors/{id}',
    summary: 'Delete a monitor and its change records.',
    scope: 'scrape',
    parameters: [idParameter('id', 'The monitor ID.')],
    response: 'Confirmation of the deletion.',
  },
  {
    method: 'post',
    path: '/api/schedules',
    summary: 'Create a schedule that runs a crawl or a monitor check on an interval.',
    scope: 'scrape',
    request: jsonBody(
      objectSchema(
        {
          kind: { type: 'string', enum: ['crawl', 'monitor'] },
          url: urlField,
          monitorId: { type: 'string' },
          intervalMs: { type: 'integer', minimum: 60_000, maximum: 604_800_000 },
          crawl: objectSchema({
            maxPages: { type: 'integer', minimum: 1, maximum: 100 },
            maxDepth: { type: 'integer', minimum: 0, maximum: 5 },
            includePatterns: { type: 'array', items: { type: 'string' } },
            excludePatterns: { type: 'array', items: { type: 'string' } },
            allowExternalLinks: { type: 'boolean' },
            goal: { type: 'string', maxLength: 300 },
          }),
        },
        ['kind', 'intervalMs'],
      ),
    ),
    status: 201,
    response: 'The created schedule.',
  },
  {
    method: 'get',
    path: '/api/schedules',
    summary: 'List the schedules.',
    scope: 'scrape',
    response: 'The schedules and their count.',
  },
  {
    method: 'get',
    path: '/api/schedules/{id}',
    summary: 'Read one schedule.',
    scope: 'scrape',
    parameters: [idParameter('id', 'The schedule ID.')],
    response: 'The schedule.',
  },
  {
    method: 'post',
    path: '/api/schedules/{id}/run',
    summary: 'Run one schedule now.',
    scope: 'scrape',
    parameters: [idParameter('id', 'The schedule ID.')],
    response: 'The schedule after the run.',
  },
  {
    method: 'delete',
    path: '/api/schedules/{id}',
    summary: 'Delete a schedule.',
    scope: 'scrape',
    parameters: [idParameter('id', 'The schedule ID.')],
    response: 'Confirmation of the deletion.',
  },
  {
    method: 'post',
    path: '/api/keys',
    summary: 'Create a pg- API key. Admin session or admin token required.',
    request: jsonBody(
      objectSchema(
        {
          name: { type: 'string', minLength: 1, maxLength: 100 },
          scopes: {
            type: 'array',
            items: {
              type: 'string',
              enum: ['scrape', 'crawl', 'map', 'batch', 'extract', 'search', 'parse', 'admin-read'],
            },
            minItems: 1,
          },
          rateLimitPerMinute: { type: 'integer', minimum: 1, maximum: 100_000 },
          monthlyQuota: { type: 'integer', minimum: 0, maximum: 100_000_000 },
          expiresAt: { type: 'string', format: 'date-time' },
        },
        ['name', 'scopes'],
      ),
    ),
    status: 201,
    response: 'The key metadata and the full key as secret. The secret is shown only in this response.',
  },
  {
    method: 'get',
    path: '/api/keys',
    summary: 'List keys by metadata. Admin session, admin token, or an admin-read key.',
    response: 'The key metadata list. Secrets and hashes are never included.',
  },
  {
    method: 'get',
    path: '/api/keys/{id}/usage',
    summary: "Read one key's usage counts by day and for the current month.",
    parameters: [idParameter('id', 'The key ID (the public identifier, not the secret).')],
    response: 'The usage counts.',
  },
  {
    method: 'post',
    path: '/api/keys/{id}/revoke',
    summary: 'Revoke a key. It stops working at once.',
    parameters: [idParameter('id', 'The key ID (the public identifier, not the secret).')],
    response: 'The key metadata after revocation.',
  },
  {
    method: 'post',
    path: '/api/keys/{id}/rotate',
    summary: 'Rotate a key: the old secret stops working and a new one is shown once.',
    parameters: [idParameter('id', 'The key ID (the public identifier, not the secret).')],
    response: 'The key metadata and the new full key as secret, shown only in this response.',
  },
  {
    method: 'post',
    path: '/api/admin/session',
    summary: 'Sign the dashboard in with the admin token. Sets the session cookie.',
    request: jsonBody(objectSchema({ token: { type: 'string', maxLength: 512 } }, ['token'])),
    response: 'Signed-in state. The session cookie is set on this response.',
  },
  {
    method: 'get',
    path: '/api/admin/session',
    summary: 'Read whether the dashboard session is signed in.',
    response: 'The signed-in state.',
  },
  {
    method: 'delete',
    path: '/api/admin/session',
    summary: 'Sign the dashboard out and clear the session cookie.',
    response: 'The signed-in state after signing out.',
  },
  {
    method: 'get',
    path: '/api/jobs',
    summary: 'List the crawl and batch jobs on this server, newest first.',
    response:
      'Job summaries: kind, status, seed address, progress and times. A job\u2019s pages are read through GET /api/crawl/{id}/results or GET /api/batch/{id}/results.',
  },
  {
    method: 'get',
    path: '/api/config/summary',
    summary: 'Which providers this server has configured, by name, and the models the language model endpoint serves.',
    response:
      'Provider names and model names only, plus whether API keys are required and whether an admin token is set. No endpoint address and no key material is ever included.',
  },
  {
    method: 'get',
    path: '/api/openapi.json',
    summary: 'This OpenAPI document.',
    response: 'The OpenAPI document for the whole API.',
  },
  {
    method: 'get',
    path: '/health',
    summary: 'Liveness only.',
    response: 'An object with ok set to true. No version or dependency detail is served here.',
  },
);

export function buildOpenApiSpec(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const operation of OPERATIONS) {
    const entry: Record<string, unknown> = {
      summary: operation.summary,
      responses: {
        [String(operation.status ?? 200)]: {
          description: operation.response,
          content: {
            [operation.path.endsWith('/stream')
              ? 'application/x-ndjson'
              : operation.path.endsWith('/html')
                ? 'text/plain'
                : 'application/json']: { schema: { type: 'object' } },
          },
        },
        '400': { description: 'The request was refused.', content: { 'application/json': { schema: errorResponse } } },
        '401': { description: 'Authentication is required or was refused.', content: { 'application/json': { schema: errorResponse } } },
        '403': { description: 'The credential does not allow this.', content: { 'application/json': { schema: errorResponse } } },
        '404': { description: 'The named thing does not exist.', content: { 'application/json': { schema: errorResponse } } },
        '429': { description: 'A rate limit, concurrency limit or quota was reached. See the Retry-After header.', content: { 'application/json': { schema: errorResponse } } },
      },
    };
    if (operation.scope) {
      entry.description = `Needs the ${operation.scope} scope when API keys are required on this server.`;
      entry.security = [{ PageGleanKey: [] }];
    }
    if (operation.parameters) entry.parameters = operation.parameters;
    if (operation.request) entry.requestBody = operation.request;
    const pathItem = (paths[operation.path] ??= {});
    pathItem[operation.method] = entry;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'PageGlean API',
      version: VERSION,
      description:
        'PageGlean turns web pages into clean markdown and structured data. Data endpoints take a pg- API key when the server is started with PAGEGLEAN_REQUIRE_KEYS=1; on an open server the same endpoints answer without one. Errors share one shape: an error object with a code, a message written for the person calling, and the request ID.',
    },
    paths,
    components: {
      securitySchemes: {
        PageGleanKey: {
          type: 'http',
          scheme: 'bearer',
          description:
            'A pg- API key, sent as a Bearer token in the Authorization header, or in the X-API-Key header. Keys in URLs are never accepted.',
        },
      },
      schemas: {
        Error: objectSchema(
          {
            error: objectSchema(
              {
                code: { type: 'string' },
                message: { type: 'string' },
                requestId: { type: 'string' },
              },
              ['code', 'message', 'requestId'],
            ),
          },
          ['error'],
        ),
      },
    },
  };
}
