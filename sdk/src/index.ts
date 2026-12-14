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
  items?: { type: ScalarType | 'object'; fields?: Record<string, FieldSpec> };
  fields?: Record<string, FieldSpec>;
  // One locator instead of label matching: a CSS selector, an XPath,
  // a regex (first group when it has one), or a collect selector for
  // repeated items.
  selector?: string;
  xpath?: string;
  regex?: string;
  collect?: string;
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

export type ScrapePresetName = 'reader' | 'index' | 'research' | 'agent';

export interface ScrapePresetInfo {
  name: ScrapePresetName;
  description: string;
  fills: string;
}

// The four named scrape presets. A preset is sent as the scrape
// request's preset field; the server expands it into output options,
// and an output option set explicitly on the same request wins.
export const SCRAPE_PRESETS: readonly ScrapePresetInfo[] = [
  {
    name: 'reader',
    description: 'A page to read: front matter, then fit markdown with boilerplate trimmed.',
    fills: 'output.format frontmatter, output.fitMarkdown true',
  },
  {
    name: 'index',
    description: 'A page to index: plain text cut into heading chunks of about 512 tokens.',
    fills: 'output.format plain, heading chunking at 512 tokens with 64 tokens of overlap',
  },
  {
    name: 'research',
    description:
      'A page to cite: fit markdown with numbered citations, cut into heading chunks of about 1000 tokens.',
    fills: 'output.format citations, output.fitMarkdown true, heading chunking at 1000 tokens',
  },
  {
    name: 'agent',
    description:
      'A page for an agent context window: fit markdown in structured chunks, capped at 4000 tokens, links kept as text and images as alt text.',
    fills:
      'output.fitMarkdown true, structured chunking at 800 tokens, a 4000 token truncate budget, link and image retention',
  },
] as const;

export interface CookieInput {
  name: string;
  value: string;
  domain?: string;
  path?: string;
}

export interface OutputOptions {
  format?: 'markdown' | 'citations' | 'frontmatter' | 'plain' | 'csv' | 'xml' | 'warc';
  fitMarkdown?: boolean;
  chunking?:
    | boolean
    | {
        maxChars?: number;
        maxTokens?: number;
        overlapChars?: number;
        overlapTokens?: number;
        strategy?: 'heading' | 'structured' | 'fixed';
      };
  tokenBudget?: { maxTokens: number; mode?: 'truncate' | 'reject' };
  retention?: { links?: 'keep' | 'text' | 'remove'; images?: 'keep' | 'alt' | 'remove' };
  markdownStyle?: {
    headingStyle?: 'atx' | 'setext';
    bulletListMarker?: '-' | '*' | '+';
    codeBlockStyle?: 'fenced' | 'indented';
    emDelimiter?: '*' | '_';
    strongDelimiter?: '**' | '__';
    linkStyle?: 'inlined' | 'referenced';
  };
}

export interface ScrapeOptions {
  actions?: BrowserAction[];
  includeScreenshot?: boolean;
  privacyMode?: boolean;
  format?: 'citations';
  includeEmbeddings?: boolean;
  transcribeMedia?: boolean;
  includeHtml?: boolean;
  // Caller page controls. Header names come from a server allowlist;
  // cookies are scoped to the target host; a script runs only when
  // allowScriptInjection is set on the same request.
  headers?: Record<string, string>;
  cookies?: CookieInput[];
  userAgent?: string;
  referer?: string;
  targetSelectors?: string[];
  removeSelectors?: string[];
  excludedTags?: string[];
  waitFor?: { selector?: string; text?: string; timeoutMs?: number };
  viewport?: { width: number; height: number; deviceScaleFactor?: number; isMobile?: boolean };
  locale?: string;
  timezoneId?: string;
  script?: { code: string; timeoutMs?: number };
  allowScriptInjection?: boolean;
  includeIframes?: boolean;
  includeShadowDom?: boolean;
  preset?: ScrapePresetName;
  output?: OutputOptions;
  retry?: {
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    retryOnStatus?: number[];
    retryOnBlock?: boolean;
  };
  proxies?: string[];
  captchaHook?: { webhookUrl: string; callerKey?: string };
  cache?: { mode?: 'default' | 'bypass' | 'serve' | 'freshness'; maxAgeSeconds?: number };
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
  fitMarkdown?: string;
  chunks?: Array<{
    index: number;
    text: string;
    headingPath: string[];
    charCount: number;
    tokenEstimate: number;
  }>;
  output?: { format: string; contentType: string; body: string };
  truncated?: boolean;
  block?: {
    blocked: true;
    reason: string;
    vendor: string | null;
    status: number;
    detail: string;
    retryable: boolean;
  };
  attempts?: Array<{
    attempt: number;
    status: number | null;
    durationMs: number;
    proxyIndex: number | null;
    outcome: 'response' | 'error';
    blockReason?: string;
    delayBeforeNextMs?: number;
  }>;
  cache?: { mode: string; hit: boolean; ageMs?: number; etag?: string; revalidated?: boolean };
  scriptResult?: { ok: boolean; error?: string; durationMs: number };
  waitSatisfied?: boolean;
  captchaHook?: { configured: true; invoked: boolean; webhookStatus?: number; detail: string };
  // Set when the address served a file instead of a page and the
  // parse pipeline read it.
  file?: {
    format: ParseFormat;
    filename: string | null;
    pages?: number;
    data?: unknown;
    vision?: { mode: 'ocr' | 'caption'; model: string };
  };
}

// --- Extract --------------------------------------------------------------

export interface ExtractOptions {
  verifyVisually?: boolean;
  format?: 'citations';
  includeEmbeddings?: boolean;
  // deterministic (the default) never calls a model for values;
  // llm-filled asks the configured model to fill only missing
  // fields, marked llm-filled in fieldSources.
  mode?: 'deterministic' | 'llm-filled';
  llmApiKey?: string;
  collectContacts?: boolean;
}

export interface Contacts {
  emails: string[];
  phones: string[];
  socialLinks: Array<{ platform: string; url: string }>;
  addresses: string[];
}

export interface ExtractInput extends ExtractOptions {
  url?: string;
  snapshotId?: string;
  // Raw HTML the caller already holds, extracted without a fetch.
  html?: string;
  baseUrl?: string;
  schema?: ExtractionSchema;
  // One example record in the shape wanted back; a schema is read
  // off its values. An alternative to schema and fields.
  example?: unknown;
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
  contacts?: Contacts;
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
  strategy?: 'bfs' | 'dfs' | 'best-first' | 'adaptive';
  concurrency?: number;
  perDomainConcurrency?: number;
  crawlDelayMs?: number;
  pathBudgets?: Array<{ pattern: string; maxPages: number }>;
  allowSubdomains?: boolean;
  allowedDomains?: string[];
  useSitemap?: boolean;
  sitemapOnly?: boolean;
  seedFromCommonPaths?: boolean;
  maxDiscovered?: number;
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
  status: 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled';
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  seedUrl?: string;
  progress: { discovered: number; completed: number; succeeded: number; failed: number; queued?: number };
  resumedCount?: number;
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

export interface MapOptions {
  sources?: {
    sitemap?: boolean;
    robots?: boolean;
    walk?: boolean;
    commonPaths?: boolean;
    feeds?: boolean;
    certificateTransparency?: boolean;
  };
  maxDepth?: number;
  maxWalkPages?: number;
  includeSubdomains?: boolean;
}

export interface MapOutcome {
  url: string;
  count: number;
  urls: string[];
  fromSitemap: number;
  fromWalk: number;
  truncated: boolean;
  [key: string]: unknown;
}

export type SearchProviderName = 'bing' | 'brave' | 'tavily' | 'exa';
export type SearchMode = 'web' | 'news' | 'images';

export interface SearchOptions {
  provider?: SearchProviderName | 'auto';
  // A caller key for the named provider, for this request only.
  apiKey?: string;
  mode?: SearchMode;
  site?: string;
  excludeSites?: string[];
  language?: string;
  country?: string;
  dateFrom?: string;
  dateTo?: string;
  freshness?: 'day' | 'week' | 'month' | 'year';
  snippetOnly?: boolean;
  includeFavicons?: boolean;
}

export interface SearchHit {
  url: string;
  title: string;
  snippet?: string;
  favicon?: string;
  publishedAt?: string;
  imageUrl?: string;
  thumbnailUrl?: string;
  source?: string;
}

export interface SearchOutcome {
  query: string;
  source: string;
  provider: SearchProviderName;
  mode: SearchMode;
  snippetOnly: boolean;
  hits: SearchHit[];
  results: ScrapeResult[];
  failures: Array<{ url: string; code: string; error: string }>;
}

export type ParseFormat =
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'csv'
  | 'xml'
  | 'json'
  | 'html'
  | 'text'
  | 'image';

export interface ParseOutcome {
  format: ParseFormat;
  filename: string | null;
  title: string | null;
  markdown: string;
  pages?: number;
  pageTexts?: Array<{ page: number; markdown: string }>;
  data?: unknown;
  vision?: { mode: 'ocr' | 'caption'; model: string };
  warnings: string[];
  // Set on a remote file parse: the address asked for and landed on.
  url?: string;
  finalUrl?: string;
  status?: number;
  contentType?: string;
}

export interface ParseHints {
  filename?: string;
  contentType?: string;
  pages?: number[];
  perPage?: boolean;
  ocr?: boolean;
  mode?: 'ocr' | 'caption';
  // A caller OCR key and model, sent as headers; the endpoint stays
  // the operator's configured one.
  ocrApiKey?: string;
  ocrModel?: string;
}

export interface ParseUrlOptions {
  baseUrl?: string;
  filename?: string;
  pages?: number[];
  perPage?: boolean;
  ocr?: boolean;
  mode?: 'ocr' | 'caption';
  ocrApiKey?: string;
  ocrModel?: string;
}

// --- Speech -----------------------------------------------------------------

export type SpeechFormat = 'mp3' | 'opus' | 'aac' | 'flac' | 'wav' | 'pcm';

export interface SpeechOptions {
  voice?: string;
  format?: SpeechFormat;
  speed?: number;
  // A model name on the operator configured endpoint.
  model?: string;
  // A caller key for this request, sent only to the operator
  // configured endpoint.
  apiKey?: string;
}

export interface SpeechResult {
  audio: Uint8Array;
  contentType: string;
  model: string | null;
  voice: string | null;
}

// --- Browser capture and profiles -------------------------------------------

export type BrowserEngineName = 'chromium' | 'firefox' | 'webkit';

export interface BrowserCaptureOptions {
  engine?: BrowserEngineName;
  actions?: BrowserAction[];
  includeScreenshot?: boolean;
  fullPageScreenshot?: boolean;
  capturePdf?: boolean;
  captureMhtml?: boolean;
  captureConsole?: boolean;
  captureNetwork?: boolean;
  captureDownloads?: { maxBytes?: number; allowedTypes?: string[] };
  profileId?: string;
  includeHtml?: boolean;
}

export interface BrowserCaptureResult {
  url: string;
  finalUrl: string;
  status: number;
  profileId?: string;
  [key: string]: unknown;
}

export interface BrowserProfile {
  id: string;
  name: string;
  engine: BrowserEngineName;
  createdAt: string;
  lastUsedAt: string | null;
  hasState: boolean;
  privacyLogEntries: number;
  encryption: 'operator-key' | 'generated-key-file';
  [key: string]: unknown;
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

// --- Token accounting -----------------------------------------------------------
//
// Adds up the token numbers results already carry: estimated
// markdown tokens from scrape receipts and job pages (or a job's
// tokensSpent total when its pages are not present), raw HTML
// estimates, and provider-reported language model tokens. A cost
// figure appears only when the caller supplies their own price per
// thousand tokens, labelled as an estimate at that price. PageGlean
// itself charges nothing and knows no provider prices.

export interface UsageSummary {
  results: number;
  markdownTokens: number;
  rawHtmlTokens: number;
  providerPromptTokens: number;
  providerCompletionTokens: number;
  providerTotalTokens: number;
  estimatedCost?: number;
  pricePerThousandTokens?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function usageNumber(record: Record<string, unknown>, name: string): number {
  const value = record[name];
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function summarizeUsage(input: unknown, pricePerThousandTokens?: number): UsageSummary {
  const summary: UsageSummary = {
    results: 0,
    markdownTokens: 0,
    rawHtmlTokens: 0,
    providerPromptTokens: 0,
    providerCompletionTokens: 0,
    providerTotalTokens: 0,
  };
  const addTokens = (value: unknown): void => {
    if (!isRecord(value)) return;
    summary.markdownTokens += usageNumber(value, 'markdown');
    summary.rawHtmlTokens += usageNumber(value, 'rawHtml');
  };
  const addProvider = (value: unknown): void => {
    if (!isRecord(value)) return;
    summary.providerPromptTokens += usageNumber(value, 'promptTokens');
    summary.providerCompletionTokens += usageNumber(value, 'completionTokens');
    summary.providerTotalTokens += usageNumber(value, 'totalTokens');
  };
  const addResult = (value: unknown): void => {
    if (!isRecord(value)) return;
    summary.results += 1;
    addProvider(value.providerUsage);
    addProvider(value.usage);
    addTokens(value.tokens);
    const pages = Array.isArray(value.pages) ? value.pages : null;
    if (pages && pages.length > 0) {
      for (const page of pages) if (isRecord(page)) addTokens(page.tokens);
    } else {
      summary.markdownTokens += usageNumber(value, 'tokensSpent');
    }
    if (Array.isArray(value.results)) {
      for (const entry of value.results) if (isRecord(entry)) addTokens(entry.tokens);
    }
  };
  if (Array.isArray(input)) {
    for (const entry of input) addResult(entry);
  } else {
    addResult(input);
  }
  if (
    pricePerThousandTokens !== undefined &&
    Number.isFinite(pricePerThousandTokens) &&
    pricePerThousandTokens >= 0
  ) {
    const billable = summary.markdownTokens + summary.providerTotalTokens;
    summary.pricePerThousandTokens = pricePerThousandTokens;
    summary.estimatedCost = Math.round((billable / 1000) * pricePerThousandTokens * 1e6) / 1e6;
  }
  return summary;
}

// --- The client -----------------------------------------------------------------

interface RequestInit2 {
  method?: 'GET' | 'POST' | 'DELETE';
  body?: unknown;
  rawBody?: Uint8Array;
  contentType?: string;
  filename?: string;
  admin?: boolean;
  headers?: Record<string, string>;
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
    return { ...headers, ...(init.headers ?? {}) };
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

  // Prometheus text metrics: request counts and handler time by
  // route shape, uptime and job gauges. Counts only, never a
  // requested address or key material.
  metrics(): Promise<string> {
    return this.requestText('/metrics');
  }

  // The prefix reading route: the page as markdown text with a
  // short front matter block, through GET /read/<address>.
  read(url: string): Promise<string> {
    return this.requestText(`/read/${url}`);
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
    embeddings: { configured: false } | { configured: true; model: string };
    transcription: { configured: false } | { configured: true; model: string };
    speech:
      | { configured: false; callerKeyAccepted: boolean; maxChars: number }
      | {
          configured: true;
          model: string;
          voice: string;
          callerKeyAccepted: boolean;
          maxChars: number;
        };
    ocr:
      | { configured: false; callerKeyAccepted: boolean }
      | { configured: true; model: string; callerKeyAccepted: boolean };
    search: { providers: string[]; defaultProvider: string };
    browser: {
      engine: BrowserEngineName;
      cdpConfigured: boolean;
      profileEncryption: string;
      downloadMaxBytes: number;
    };
    crawl: { maxPages: number; maxDiscovered: number };
    jobs: { persist: boolean; maxConcurrent: number; maxStored: number };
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

  // A scrape with one of the four named presets. Options set
  // alongside the preset win over the preset's own values.
  scrapeWithPreset(
    url: string,
    preset: ScrapePresetName,
    options: ScrapeOptions = {},
  ): Promise<ScrapeResult> {
    return this.scrape(url, { ...options, preset });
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

  compare(
    urls: string[],
    schema: ExtractionSchema | undefined,
    options: ExtractOptions & { example?: unknown } = {},
  ): Promise<CompareResult> {
    return this.request('/api/compare', {
      method: 'POST',
      body: { urls, ...(schema ? { schema } : {}), ...options },
    });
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

  map(url: string, limit?: number, options: MapOptions = {}): Promise<MapOutcome> {
    return this.request('/api/map', {
      method: 'POST',
      body: { url, ...(limit !== undefined ? { limit } : {}), ...options },
    });
  }

  search(query: string, limit?: number, options: SearchOptions = {}): Promise<SearchOutcome> {
    return this.request('/api/search', {
      method: 'POST',
      body: { query, ...(limit !== undefined ? { limit } : {}), ...options },
    });
  }

  // Parses an uploaded file. The file bytes are the request body, as
  // the endpoint defines; the filename and content type travel as
  // hints in headers.
  parse(data: Uint8Array, hints: ParseHints = {}): Promise<ParseOutcome> {
    const query = new URLSearchParams();
    if (hints.pages && hints.pages.length > 0) query.set('pages', hints.pages.join(','));
    if (hints.perPage) query.set('perPage', '1');
    if (hints.ocr !== undefined) query.set('ocr', hints.ocr ? '1' : '0');
    if (hints.mode) query.set('mode', hints.mode);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return this.request(`/api/parse${suffix}`, {
      method: 'POST',
      rawBody: data,
      contentType: hints.contentType ?? 'application/octet-stream',
      ...(hints.filename ? { filename: hints.filename } : {}),
      headers: {
        ...(hints.ocrApiKey ? { 'x-ocr-api-key': hints.ocrApiKey } : {}),
        ...(hints.ocrModel ? { 'x-ocr-model': hints.ocrModel } : {}),
      },
    });
  }

  // Parses a remote file at a URL, or raw HTML, through the same
  // endpoint's JSON form. Exactly one of url and html.
  parseRemote(
    input: { url: string } | { html: string },
    options: ParseUrlOptions = {},
  ): Promise<ParseOutcome> {
    const { ocrApiKey, ocrModel, ...body } = options;
    return this.request('/api/parse', {
      method: 'POST',
      body: { ...input, ...body },
      headers: {
        ...(ocrApiKey ? { 'x-ocr-api-key': ocrApiKey } : {}),
        ...(ocrModel ? { 'x-ocr-model': ocrModel } : {}),
      },
    });
  }

  // Turns text into speech audio through the speech endpoint the
  // server operator configured. Answers with a PageGleanError whose
  // code is SPEECH_NOT_CONFIGURED and status 501 when no endpoint is
  // configured; PageGlean ships no voice of its own.
  async speech(text: string, options: SpeechOptions = {}): Promise<SpeechResult> {
    const response = await this.send(`${this.baseUrl}/api/speech`, {
      method: 'POST',
      headers: { ...this.headers({ body: {} }) },
      body: JSON.stringify({ text, ...options }),
    });
    if (!response.ok) throw await this.errorFrom(response);
    return {
      audio: new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      model: response.headers.get('x-pageglean-speech-model'),
      voice: response.headers.get('x-pageglean-speech-voice'),
    };
  }

  // Renders a page and returns the captures a scrape does not:
  // full-page screenshot, page PDF, MHTML, console messages, network
  // record and downloads, optionally inside a persistent profile.
  browserCapture(url: string, options: BrowserCaptureOptions = {}): Promise<BrowserCaptureResult> {
    return this.request('/api/browser/capture', { method: 'POST', body: { url, ...options } });
  }

  createBrowserProfile(
    name: string,
    engine?: BrowserEngineName,
  ): Promise<BrowserProfile> {
    return this.request('/api/browser/profiles', {
      method: 'POST',
      body: { name, ...(engine ? { engine } : {}) },
    });
  }

  listBrowserProfiles(): Promise<{ profiles: BrowserProfile[]; count: number }> {
    return this.request('/api/browser/profiles');
  }

  getBrowserProfile(
    id: string,
  ): Promise<BrowserProfile & { privacyLog: Array<Record<string, unknown>> }> {
    return this.request(`/api/browser/profiles/${encodeURIComponent(id)}`);
  }

  deleteBrowserProfile(id: string): Promise<{ deleted: boolean }> {
    return this.request(`/api/browser/profiles/${encodeURIComponent(id)}`, {
      method: 'DELETE',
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

  pauseCrawl(id: string): Promise<JobSummary> {
    return this.request(`/api/crawl/${encodeURIComponent(id)}/pause`, { method: 'POST', body: {} });
  }

  resumeCrawl(id: string): Promise<JobSummary> {
    return this.request(`/api/crawl/${encodeURIComponent(id)}/resume`, { method: 'POST', body: {} });
  }

  // The standalone scraper script repeating this crawl without
  // PageGlean: one dependency-free Node file, no key or webhook
  // secret in it.
  crawlScript(id: string): Promise<string> {
    return this.requestText(`/api/crawl/${encodeURIComponent(id)}/script`);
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

  pauseBatch(id: string): Promise<JobSummary> {
    return this.request(`/api/batch/${encodeURIComponent(id)}/pause`, { method: 'POST', body: {} });
  }

  resumeBatch(id: string): Promise<JobSummary> {
    return this.request(`/api/batch/${encodeURIComponent(id)}/resume`, { method: 'POST', body: {} });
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
      if (summary.status === 'failed' || summary.status === 'cancelled' || summary.status === 'paused') {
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
