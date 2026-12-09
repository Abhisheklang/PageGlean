// The TypeScript client for a PageGlean server. Every method is one
// API endpoint: the client sends the request the OpenAPI document at
// GET /api/openapi.json describes, and returns the parsed response.
// A refused request throws PageGleanError carrying the server's own
// error code, message and HTTP status, so a caller can act on the
// code instead of parsing text.
//
// Two credentials, kept separate as they are on the server: apiKey is
// a pg- key for the data endpoints, sent as a Bearer token; adminToken
// is the operator token, used only by the key management methods.
// Neither is ever put in a URL.

export interface PageGleanOptions {
  // The server address. Default http://localhost:3000.
  baseUrl?: string;
  // A pg- API key, for servers that require keys (or meter them).
  apiKey?: string;
  // The operator's admin token, for the key management methods only.
  adminToken?: string;
  // The fetch implementation to use. Default: the global fetch.
  fetchFn?: typeof fetch;
  // How long a single request may take before it is given up on, in
  // milliseconds. Default: no limit, matching fetch itself. When a
  // request passes the limit it fails with a PageGleanError whose
  // code is TIMEOUT. For streamed responses the limit covers the
  // wait for the response to start, not the stream itself.
  timeoutMs?: number;
  // How long waitForCrawl and waitForBatch wait between status reads.
  pollDelayMs?: number;
  // How long the wait helpers keep polling before giving up.
  pollTimeoutMs?: number;
}

export class PageGleanError extends Error {
  readonly code: string;
  readonly status: number;
  readonly requestId?: string;

  constructor(message: string, code: string, status: number, requestId?: string) {
    super(message);
    this.name = 'PageGleanError';
    this.code = code;
    this.status = status;
    this.requestId = requestId;
  }
}

// --- Shared shapes ------------------------------------------------------

export type ScalarType = 'string' | 'number' | 'boolean';

export interface FieldSpec {
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  description?: string;
  items?: { type: ScalarType };
  fields?: Record<string, FieldSpec>;
}

export interface ExtractionSchema {
  type: 'object';
  fields: Record<string, FieldSpec>;
}

export interface ProviderUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface PickPreviewResult {
  finalUrl: string;
  title: string;
  engine: string;
  snapshotId: string | null;
  // The page with scripts, handlers and subresource loads removed,
  // safe to display for picking elements out of it.
  html: string;
}

export interface WebhookConfig {
  url: string;
  secret: string;
}

export interface WebhookDelivery {
  id: string;
  event: string;
  url: string;
  status: 'delivered' | 'failed';
  attempts: number;
  lastStatus: number | null;
  deliveredAt: string | null;
  error?: string;
}

export interface JobBudget {
  maxTokens?: number;
  maxDurationMs?: number;
}

// --- Scrape ---------------------------------------------------------------

export type BrowserAction =
  | { type: 'wait'; ms: number }
  | { type: 'scroll'; amount?: number }
  | { type: 'click'; selector: string }
  | { type: 'type'; selector: string; text: string };

export interface ActionResult {
  type: string;
  ok: boolean;
  error?: string;
}

export interface ScrapeOptions {
  actions?: BrowserAction[];
  includeScreenshot?: boolean;
  privacyMode?: boolean;
  format?: 'citations';
  includeEmbeddings?: boolean;
  transcribeMedia?: boolean;
  includeHtml?: boolean;
}

export interface QualityReport {
  score: number;
  textLength: number;
  linkDensity: number;
  escalatedToBrowser: boolean;
}

export interface NetworkLogEntry {
  host: string;
  reason: 'page' | 'redirect' | 'robots' | 'subresource';
  decision: 'allowed' | 'blocked';
  count?: number;
}

export interface CitationSource {
  index: number;
  url: string;
  title: string | null;
  fetchedAt: string;
  snapshotId?: string;
}

export interface EmbeddingsBlock {
  model: string;
  chunks: Array<{ index: number; vector: number[] }>;
}

export interface ScrapeResult {
  url: string;
  finalUrl: string;
  status: number;
  title: string | null;
  description: string | null;
  markdown: string;
  links: string[];
  engine: 'fetch' | 'browser';
  quality: QualityReport;
  tokens: { rawHtml: number; markdown: number; savedPercent: number };
  fetchTimeMs: number;
  warnings: string[];
  snapshotId?: string;
  screenshot?: string;
  screenshotBytes?: number;
  actionResults?: ActionResult[];
  networkLog?: NetworkLogEntry[];
  sources?: CitationSource[];
  embeddings?: EmbeddingsBlock;
  html?: string;
  htmlTruncated?: boolean;
}

// --- Extract --------------------------------------------------------------

export interface ExtractOptions {
  verifyVisually?: boolean;
  format?: 'citations';
  includeEmbeddings?: boolean;
}

export interface ExtractInput extends ExtractOptions {
  url?: string;
  snapshotId?: string;
  schema?: ExtractionSchema;
  // Plain-language field descriptions, as an alternative to schema.
  fields?: string[];
  // A model name to serve this request, sent to the operator's
  // configured endpoint. Only applies with fields; refused when no
  // provider is configured.
  model?: string;
}

export interface ExtractResult {
  url: string;
  finalUrl?: string;
  snapshotId?: string;
  engine?: string;
  data: Record<string, unknown>;
  fieldSources: Record<string, string>;
  missing: string[];
  qualityScore: number | null;
  recipeUsed: boolean;
  recipeHealed: string[];
  verified?: Record<string, boolean>;
  sources?: CitationSource[];
  citations?: Record<string, number[]>;
  embeddings?: EmbeddingsBlock;
  schemaSource?: 'deterministic' | 'provider';
  providerUsage?: ProviderUsage;
  // The model that served the request, when the schema came from
  // the provider route.
  modelUsed?: string;
  warnings: string[];
}

export interface CompareResult {
  sources: Array<{
    url: string;
    qualityScore: number | null;
    engine?: string;
    snapshotId?: string;
    error?: string;
  }>;
  rows: Array<{ field: string; values: unknown[]; fieldSources: Array<string | null> }>;
  warnings: string[];
}

export interface InferSchemaInput {
  url?: string;
  snapshotId?: string;
  // A model name to serve this request, on the operator's
  // configured endpoint. Refused when no provider is configured.
  model?: string;
}

export interface InferSchemaResult {
  url?: string;
  finalUrl?: string;
  snapshotId?: string;
  title?: string | null;
  schema: ExtractionSchema;
  schemaSource: 'deterministic' | 'provider';
  warnings: string[];
  usage?: ProviderUsage;
  // The model that served the request, on the provider route.
  model?: string;
}

// --- Ask and entities -------------------------------------------------------

export interface AskInput {
  question: string;
  crawlJobId?: string;
  snapshotIds?: string[];
  // A model name to serve this request, on the operator's
  // configured endpoint. Refused when no provider is configured.
  model?: string;
}

export interface AskPassage {
  text: string;
  url: string;
  snapshotId?: string;
  score: number;
}

export interface AskResult {
  question: string;
  answer: string | null;
  answerSource: 'extractive' | 'provider';
  passages: AskPassage[];
  note?: string;
  usage?: ProviderUsage;
  // The model that served the request, on the provider route.
  model?: string;
}

export interface EntityGroup {
  canonical: string;
  count: number;
  variants: Array<{ value: string; count: number }>;
  urls: string[];
}

export interface EntitiesInput {
  extractions?: Array<{ url?: string; data: Record<string, unknown> }>;
  crawlJobId?: string;
  schema?: ExtractionSchema;
}

export interface EntitiesResult {
  fields: Record<string, EntityGroup[]>;
  sourcesUsed: number;
}

// --- Jobs -------------------------------------------------------------------

export interface CrawlOptions {
  maxPages?: number;
  maxDepth?: number;
  includePatterns?: string[];
  excludePatterns?: string[];
  allowExternalLinks?: boolean;
  goal?: string;
  stopWhenScoreBelow?: number;
  autoTag?: boolean;
  budget?: JobBudget;
  webhook?: WebhookConfig;
}

export interface BatchOptions {
  budget?: JobBudget;
  webhook?: WebhookConfig;
}

export interface JobStarted {
  id: string;
  kind: 'crawl' | 'batch';
  status: string;
}

export interface JobSummary {
  id: string;
  kind: 'crawl' | 'batch';
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  seedUrl?: string;
  progress: { discovered: number; completed: number; succeeded: number; failed: number };
  note?: string;
  budgetReached?: string;
  tokensSpent?: number;
}

export interface JobPage {
  url: string;
  finalUrl: string;
  status: number;
  title: string | null;
  markdown: string;
  snapshotId?: string;
  relevanceScore?: number;
  tags?: string[];
}

export interface JobFailure {
  url: string;
  code: string;
  error: string;
  status?: number;
}

export interface JobResults {
  id: string;
  kind: 'crawl' | 'batch';
  status: string;
  pages: JobPage[];
  failures: JobFailure[];
  note?: string;
  budgetReached?: string;
  tokensSpent?: number;
  webhook?: { url: string };
  deliveries?: WebhookDelivery[];
}

export type JobStreamEvent =
  | { type: 'page'; page: JobPage }
  | { type: 'failure'; failure: JobFailure }
  | { type: 'summary'; summary: JobSummary };

// --- Map, search, parse -----------------------------------------------------

export interface MapOutcome {
  url: string;
  count: number;
  urls: string[];
  fromSitemap: number;
  fromWalk: number;
  truncated: boolean;
}

export interface SearchOutcome {
  query: string;
  source: string;
  results: ScrapeResult[];
  failures: Array<{ url: string; code: string; error: string }>;
}

export interface ParseOutcome {
  format: 'pdf' | 'html' | 'text';
  filename: string | null;
  title: string | null;
  markdown: string;
  pages?: number;
  warnings: string[];
}

export interface ParseHints {
  filename?: string;
  contentType?: string;
}

// --- Snapshots and recipes ----------------------------------------------------

export interface SnapshotMeta {
  id: string;
  url: string;
  requestedUrl: string;
  fetchedAt: string;
  status: number;
  engine: string;
  qualityScore: number;
  contentHash: string;
  htmlBytes: number;
  markdownBytes: number;
  tags?: string[];
}

export interface Snapshot extends SnapshotMeta {
  markdown: string;
}

export interface SnapshotList {
  snapshots: SnapshotMeta[];
  count: number;
  bytesUsed: number;
  bytesCap: number;
  directory: string;
}

export interface Recipe {
  host: string;
  fields: Record<string, string>;
  actions?: BrowserAction[];
  createdAt: string;
  updatedAt: string;
  healedCount: number;
  uses: number;
}

export interface SaveRecipeInput {
  url?: string;
  host?: string;
  fields?: Record<string, string>;
  actions?: BrowserAction[];
  derive?: { snapshotId: string; schema: ExtractionSchema };
}

// --- Monitors and schedules ---------------------------------------------------

export interface WebhookDeliveryRecord extends WebhookDelivery {}

export interface Monitor {
  id: string;
  url: string;
  intervalMs: number;
  createdAt: string;
  lastCheckedAt: string | null;
  lastSnapshotId: string | null;
  checks: number;
  webhook?: { url: string };
  deliveries?: WebhookDelivery[];
}

export interface CreateMonitorInput {
  url: string;
  intervalMs: number;
  webhook?: WebhookConfig;
}

export interface ChangeRecord {
  id: string;
  monitorId: string;
  checkedAt: string;
  snapshotId: string | null;
  previousSnapshotId: string | null;
  baseline?: boolean;
  error?: string;
  changed: boolean;
  titleChanged: boolean;
  headingsAdded: string[];
  headingsRemoved: string[];
  paragraphsAdded: number;
  paragraphsRemoved: number;
  paragraphsChanged: number;
}

export interface ScheduleCrawlOptions {
  maxPages?: number;
  maxDepth?: number;
  includePatterns?: string[];
  excludePatterns?: string[];
  allowExternalLinks?: boolean;
  goal?: string;
}

export interface Schedule {
  id: string;
  kind: 'crawl' | 'monitor';
  url: string;
  monitorId?: string;
  crawl?: Required<Omit<ScheduleCrawlOptions, 'goal'>> & { goal?: string };
  intervalMs: number;
  createdAt: string;
  lastRunAt: string | null;
  lastJobId?: string;
  runs: number;
  lastDigest: string | null;
}

export interface CreateScheduleInput {
  kind: 'crawl' | 'monitor';
  url?: string;
  monitorId?: string;
  intervalMs: number;
  crawl?: ScheduleCrawlOptions;
}

// --- Quarry export ------------------------------------------------------------

export interface QuarryRecord {
  url: string;
  source: string;
  title: string;
  headings: string;
  text: string;
}

export interface QuarryExportInput {
  jobId?: string;
  snapshotIds?: string[];
}

export interface QuarryExportResult {
  count: number;
  records: QuarryRecord[];
  jsonl: string;
  written: boolean;
  path: string | null;
  appended: number;
  skippedDuplicates: number;
}

// --- Keys ---------------------------------------------------------------------

export type KeyScope =
  | 'scrape'
  | 'crawl'
  | 'map'
  | 'batch'
  | 'extract'
  | 'search'
  | 'parse'
  | 'admin-read';

export interface KeyMetadata {
  id: string;
  name: string;
  scopes: KeyScope[];
  suffix: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revoked: boolean;
  rateLimitPerMinute: number;
  monthlyQuota: number;
}

export interface CreateKeyInput {
  name: string;
  scopes: KeyScope[];
  rateLimitPerMinute?: number;
  monthlyQuota?: number;
  expiresAt?: string;
}

export interface KeyCreated {
  key: KeyMetadata;
  secret: string;
}

export interface KeyUsage {
  keyId: string;
  name: string;
  days: Array<{ date: string; requests: number }>;
  month: { month: string; requests: number };
  total: number;
}

// --- The client -----------------------------------------------------------------

interface RequestInit2 {
  method?: 'GET' | 'POST' | 'DELETE';
  body?: unknown;
  rawBody?: Uint8Array;
  contentType?: string;
  filename?: string;
  admin?: boolean;
}

export class PageGlean {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly adminToken?: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs?: number;
  private readonly pollDelayMs: number;
  private readonly pollTimeoutMs: number;

  constructor(options: PageGleanOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'http://localhost:3000').replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.adminToken = options.adminToken;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs;
    this.pollDelayMs = options.pollDelayMs ?? 1000;
    this.pollTimeoutMs = options.pollTimeoutMs ?? 600_000;
  }

  private headers(init: RequestInit2): Record<string, string> {
    const headers: Record<string, string> = {};
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    if (init.contentType) headers['content-type'] = init.contentType;
    if (init.filename) headers['x-filename'] = init.filename;
    const credential = init.admin ? this.adminToken : this.apiKey;
    if (credential) headers.authorization = `Bearer ${credential}`;
    return headers;
  }

  private async errorFrom(response: Response): Promise<PageGleanError> {
    const text = await response.text();
    try {
      const parsed = JSON.parse(text) as {
        error?: { code?: string; message?: string; requestId?: string };
      };
      if (parsed.error && typeof parsed.error.message === 'string') {
        return new PageGleanError(
          parsed.error.message,
          parsed.error.code ?? 'HTTP_ERROR',
          response.status,
          parsed.error.requestId,
        );
      }
    } catch {
      // Fall through to the plain status message below.
    }
    return new PageGleanError(
      `The PageGlean server answered with status ${response.status}.`,
      'HTTP_ERROR',
      response.status,
    );
  }

  // One fetch with the client's timeout applied. The timer is
  // cleared as soon as the response starts arriving, so a streamed
  // body is never cut off by it. A failure to connect and a timeout
  // are reported as different error codes.
  private async send(url: string, init: Record<string, unknown>): Promise<Response> {
    const controller = this.timeoutMs !== undefined ? new AbortController() : undefined;
    const timer =
      controller && this.timeoutMs !== undefined
        ? setTimeout(() => controller.abort(), this.timeoutMs)
        : undefined;
    try {
      return await this.fetchFn(url, {
        ...init,
        ...(controller ? { signal: controller.signal } : {}),
      } as Parameters<typeof fetch>[1]);
    } catch {
      if (controller?.signal.aborted) {
        throw new PageGleanError(
          `The PageGlean server at ${this.baseUrl} did not answer within ${this.timeoutMs} ms.`,
          'TIMEOUT',
          0,
        );
      }
      throw new PageGleanError(
        `The PageGlean server at ${this.baseUrl} could not be reached. Check the address and that the server is running.`,
        'NETWORK',
        0,
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async request<T>(path: string, init: RequestInit2 = {}): Promise<T> {
    const response = await this.send(`${this.baseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: this.headers(init),
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      ...(init.rawBody !== undefined ? { body: init.rawBody as unknown as string } : {}),
    });
    if (!response.ok) throw await this.errorFrom(response);
    return (await response.json()) as T;
  }

  private async requestText(path: string): Promise<string> {
    const response = await this.send(`${this.baseUrl}${path}`, { headers: this.headers({}) });
    if (!response.ok) throw await this.errorFrom(response);
    return response.text();
  }

  // Server and spec

  health(): Promise<{ ok: boolean }> {
    return this.request('/health');
  }

  openapi(): Promise<Record<string, unknown>> {
    return this.request('/api/openapi.json');
  }

  // What the server has configured, as names only: whether each of
  // the language model, embeddings and transcription layers is
  // configured, the provider name, and the model names the endpoint
  // serves. Never an address or a key.
  configSummary(): Promise<{
    requireKeys: boolean;
    adminConfigured: boolean;
    llm:
      | { configured: false }
      | { configured: true; provider: string; model: string; models: string[] };
    embeddings: { configured: false } | { configured: true; provider: string; model: string };
    transcription: { configured: false } | { configured: true; provider: string; model: string };
  }> {
    return this.request('/api/config/summary');
  }

  // Every crawl and batch job on the server, newest first.
  jobs(): Promise<{ jobs: JobSummary[]; count: number }> {
    return this.request('/api/jobs');
  }

  // Reading pages

  scrape(url: string, options: ScrapeOptions = {}): Promise<ScrapeResult> {
    return this.request('/api/scrape', { method: 'POST', body: { url, ...options } });
  }

  extract(input: ExtractInput): Promise<ExtractResult> {
    return this.request('/api/extract', { method: 'POST', body: input });
  }

  // Fetches a page and returns an inert rendering of it, with
  // scripts, handlers and subresource loads removed: the view the
  // playground's page-pick mode shows.
  pickPreview(url: string): Promise<PickPreviewResult> {
    return this.request('/api/pick/preview', { method: 'POST', body: { url } });
  }

  compare(urls: string[], schema: ExtractionSchema, options: ExtractOptions = {}): Promise<CompareResult> {
    return this.request('/api/compare', { method: 'POST', body: { urls, schema, ...options } });
  }

  inferSchema(input: InferSchemaInput): Promise<InferSchemaResult> {
    return this.request('/api/infer-schema', { method: 'POST', body: input });
  }

  ask(input: AskInput): Promise<AskResult> {
    return this.request('/api/ask', { method: 'POST', body: input });
  }

  entities(input: EntitiesInput): Promise<EntitiesResult> {
    return this.request('/api/entities', { method: 'POST', body: input });
  }

  map(url: string, limit?: number): Promise<MapOutcome> {
    return this.request('/api/map', {
      method: 'POST',
      body: { url, ...(limit !== undefined ? { limit } : {}) },
    });
  }

  search(query: string, limit?: number): Promise<SearchOutcome> {
    return this.request('/api/search', {
      method: 'POST',
      body: { query, ...(limit !== undefined ? { limit } : {}) },
    });
  }

  // Parses an uploaded file. The file bytes are the request body, as
  // the endpoint defines; the filename and content type travel as
  // hints in headers.
  parse(data: Uint8Array, hints: ParseHints = {}): Promise<ParseOutcome> {
    return this.request('/api/parse', {
      method: 'POST',
      rawBody: data,
      contentType: hints.contentType ?? 'application/octet-stream',
      ...(hints.filename ? { filename: hints.filename } : {}),
    });
  }

  // Jobs

  startCrawl(url: string, options: CrawlOptions = {}): Promise<JobStarted> {
    return this.request('/api/crawl', { method: 'POST', body: { url, ...options } });
  }

  getCrawl(id: string): Promise<JobSummary> {
    return this.request(`/api/crawl/${encodeURIComponent(id)}`);
  }

  crawlResults(id: string): Promise<JobResults> {
    return this.request(`/api/crawl/${encodeURIComponent(id)}/results`);
  }

  waitForCrawl(id: string): Promise<JobResults> {
    return this.waitForJob('crawl', id);
  }

  cancelCrawl(id: string): Promise<JobSummary> {
    return this.request(`/api/crawl/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  streamCrawl(id: string): AsyncGenerator<JobStreamEvent> {
    return this.streamJob('crawl', id);
  }

  startBatch(urls: string[], options: BatchOptions = {}): Promise<JobStarted> {
    return this.request('/api/batch', { method: 'POST', body: { urls, ...options } });
  }

  getBatch(id: string): Promise<JobSummary> {
    return this.request(`/api/batch/${encodeURIComponent(id)}`);
  }

  batchResults(id: string): Promise<JobResults> {
    return this.request(`/api/batch/${encodeURIComponent(id)}/results`);
  }

  waitForBatch(id: string): Promise<JobResults> {
    return this.waitForJob('batch', id);
  }

  cancelBatch(id: string): Promise<JobSummary> {
    return this.request(`/api/batch/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  streamBatch(id: string): AsyncGenerator<JobStreamEvent> {
    return this.streamJob('batch', id);
  }

  private async waitForJob(kind: 'crawl' | 'batch', id: string): Promise<JobResults> {
    const deadline = Date.now() + this.pollTimeoutMs;
    for (;;) {
      const summary = kind === 'crawl' ? await this.getCrawl(id) : await this.getBatch(id);
      if (summary.status === 'done') {
        return kind === 'crawl' ? this.crawlResults(id) : this.batchResults(id);
      }
      if (summary.status === 'failed' || summary.status === 'cancelled') {
        throw new PageGleanError(
          summary.note ?? `The ${kind} job ended as ${summary.status} before it finished.`,
          'JOB_NOT_DONE',
          0,
        );
      }
      if (Date.now() > deadline) {
        throw new PageGleanError(
          `The ${kind} job did not finish within ${Math.round(this.pollTimeoutMs / 1000)} seconds. Its ID is ${id}.`,
          'JOB_TIMEOUT',
          0,
        );
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, this.pollDelayMs));
    }
  }

  private async *streamJob(
    kind: 'crawl' | 'batch',
    id: string,
  ): AsyncGenerator<JobStreamEvent> {
    const response = await this.send(
      `${this.baseUrl}/api/${kind}/${encodeURIComponent(id)}/stream`,
      { headers: this.headers({}) },
    );
    if (!response.ok) throw await this.errorFrom(response);
    if (!response.body) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) yield JSON.parse(line) as JobStreamEvent;
        newline = buffer.indexOf('\n');
      }
    }
    const tail = buffer.trim();
    if (tail) yield JSON.parse(tail) as JobStreamEvent;
  }

  // Snapshots and recipes

  listSnapshots(limit?: number): Promise<SnapshotList> {
    const query = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : '';
    return this.request(`/api/snapshots${query}`);
  }

  getSnapshot(id: string): Promise<Snapshot> {
    return this.request(`/api/snapshots/${encodeURIComponent(id)}`);
  }

  getSnapshotHtml(id: string): Promise<string> {
    return this.requestText(`/api/snapshots/${encodeURIComponent(id)}/html`);
  }

  reextractSnapshot(
    id: string,
    schema: ExtractionSchema,
    options: ExtractOptions = {},
  ): Promise<ExtractResult> {
    return this.request(`/api/snapshots/${encodeURIComponent(id)}/reextract`, {
      method: 'POST',
      body: { schema, ...options },
    });
  }

  listRecipes(): Promise<{ recipes: Recipe[]; count: number }> {
    return this.request('/api/recipes');
  }

  saveRecipe(input: SaveRecipeInput): Promise<{ recipe: Recipe }> {
    return this.request('/api/recipes', { method: 'POST', body: input });
  }

  getRecipe(host: string): Promise<{ recipe: Recipe }> {
    return this.request(`/api/recipes/${encodeURIComponent(host)}`);
  }

  deleteRecipe(host: string): Promise<{ deleted: boolean; host: string }> {
    return this.request(`/api/recipes/${encodeURIComponent(host)}`, { method: 'DELETE' });
  }

  // Monitors and schedules

  createMonitor(input: CreateMonitorInput): Promise<{ monitor: Monitor }> {
    return this.request('/api/monitors', { method: 'POST', body: input });
  }

  listMonitors(): Promise<{ monitors: Monitor[]; count: number }> {
    return this.request('/api/monitors');
  }

  getMonitor(id: string): Promise<{ monitor: Monitor }> {
    return this.request(`/api/monitors/${encodeURIComponent(id)}`);
  }

  listMonitorChanges(
    id: string,
  ): Promise<{ monitorId: string; changes: ChangeRecord[]; count: number }> {
    return this.request(`/api/monitors/${encodeURIComponent(id)}/changes`);
  }

  checkMonitor(id: string): Promise<{ change: ChangeRecord }> {
    return this.request(`/api/monitors/${encodeURIComponent(id)}/check`, {
      method: 'POST',
      body: {},
    });
  }

  deleteMonitor(id: string): Promise<{ deleted: boolean; id: string }> {
    return this.request(`/api/monitors/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  createSchedule(input: CreateScheduleInput): Promise<{ schedule: Schedule }> {
    return this.request('/api/schedules', { method: 'POST', body: input });
  }

  listSchedules(): Promise<{ schedules: Schedule[]; count: number }> {
    return this.request('/api/schedules');
  }

  getSchedule(id: string): Promise<{ schedule: Schedule }> {
    return this.request(`/api/schedules/${encodeURIComponent(id)}`);
  }

  runSchedule(id: string): Promise<{ schedule: Schedule }> {
    return this.request(`/api/schedules/${encodeURIComponent(id)}/run`, {
      method: 'POST',
      body: {},
    });
  }

  deleteSchedule(id: string): Promise<{ deleted: boolean; id: string }> {
    return this.request(`/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  // The Quarry handoff: stored results as Quarry page records. See
  // the README's integrations section for how the records are used.

  exportToQuarry(input: QuarryExportInput): Promise<QuarryExportResult> {
    return this.request('/api/export/quarry', { method: 'POST', body: input });
  }

  // Key management. These use the adminToken option, never the API
  // key: issuing and revoking keys is the operator's work.

  createKey(input: CreateKeyInput): Promise<KeyCreated> {
    return this.request('/api/keys', { method: 'POST', body: input, admin: true });
  }

  listKeys(): Promise<{ keys: KeyMetadata[]; count: number }> {
    return this.request('/api/keys', { admin: true });
  }

  keyUsage(id: string): Promise<KeyUsage> {
    return this.request(`/api/keys/${encodeURIComponent(id)}/usage`, { admin: true });
  }

  revokeKey(id: string): Promise<{ key: KeyMetadata }> {
    return this.request(`/api/keys/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
      body: {},
      admin: true,
    });
  }

  rotateKey(id: string): Promise<KeyCreated> {
    return this.request(`/api/keys/${encodeURIComponent(id)}/rotate`, {
      method: 'POST',
      body: {},
      admin: true,
    });
  }

  // The dashboard session. A session is a cookie; this client does
  // not keep cookies between calls, so these methods exist for
  // completeness and for callers whose fetch implementation manages
  // cookies itself. Day to day, the adminToken option is the route in.

  createAdminSession(token: string): Promise<{ signedIn: boolean }> {
    return this.request('/api/admin/session', { method: 'POST', body: { token } });
  }

  getAdminSession(): Promise<{ signedIn: boolean }> {
    return this.request('/api/admin/session');
  }

  deleteAdminSession(): Promise<{ signedIn: boolean }> {
    return this.request('/api/admin/session', { method: 'DELETE' });
  }
}

export default PageGlean;
