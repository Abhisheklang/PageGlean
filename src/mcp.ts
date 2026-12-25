#!/usr/bin/env node
// PageGlean as an MCP server: scrape, extract, compare, infer,
// crawl, batch, map, search, parse, speech, recipes, monitors,
// schedules, snapshots, jobs, presets and token accounting tools
// over stdio,
// for MCP clients (editors and agent
// harnesses) to launch directly. This is a separate entry point from
// the web server; nothing here opens a port. The tools call the same
// core services the HTTP API calls, in-process, so the address
// policy, robots handling and rate care are identical.
//
// The protocol is the small JSON-RPC subset MCP needs: initialize,
// notifications/initialized, ping, tools/list and tools/call,
// newline-delimited on stdio. Protocol output goes to stdout and
// nothing else may write there; diagnostics go to stderr.
//
// Configuration comes from the same PAGEGLEAN_ variables as the web
// server, validated the same way: an invalid value stops this
// process with one plain line on stderr.

import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { ConfigError, loadConfig, VERSION, type AppConfig } from './config.js';
import { runCrawl } from './crawl/crawler.js';
import { RecipeStore } from './extract/recipes.js';
import { parseExtractionSchema } from './extract/schema.js';
import { ExtractService } from './extract/service.js';
import { ScrapeError } from './guard/errors.js';
import { JobRunner, JobStore, summarizeJob } from './jobs/store.js';
import { MapService } from './map/siteMap.js';
import { ScrapeService } from './scrape/service.js';
import { SearchService } from './search/search.js';
import { SnapshotStore } from './snapshots/store.js';
import { SCRAPE_PRESETS } from './distribution/presets.js';
import { summarizeUsage } from './distribution/usage.js';
import { inferSchemaFromHtml } from './extract/infer.js';
import { runBatch } from './jobs/work.js';
import { groupEntities } from './llm/entities.js';
import { MonitorStore } from './monitors/store.js';
import { parseFile } from './parse/parseFile.js';
import { parseRemoteUrl } from './parse/remote.js';
import { synthesizeSpeech, type SpeechFormat } from './llm/speech.js';
import { generateScraperScript } from './crawl/scriptExport.js';
import type { CrawlOptions } from './crawl/crawler.js';

const PROTOCOL_VERSION = '2025-03-26';
// Versions this server can actually speak. Initialize answers with
// the client's version when it is one of these, and with the newest
// supported version otherwise, so a client never believes a dialect
// was agreed that the server does not implement.
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function fail(message: string): never {
  throw new ScrapeError('INVALID_REQUEST', message);
}

function requireString(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== 'string' || value.length === 0) {
    fail(`The ${name} argument is required and must be a string.`);
  }
  return value as string;
}

function optionalNumber(args: Record<string, unknown>, name: string): number | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`The ${name} argument must be a number.`);
  }
  return value;
}

function optionalBoolean(args: Record<string, unknown>, name: string): boolean | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') fail(`The ${name} argument must be true or false.`);
  return value;
}

function optionalString(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    fail(`The ${name} argument must be a non-empty string.`);
  }
  return value;
}

function stringList(args: Record<string, unknown>, name: string, max: number): string[] {
  const value = args[name];
  if (!Array.isArray(value) || value.length === 0 || value.length > max ||
      value.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    fail(`The ${name} argument must be a list of 1 to ${max} non-empty strings.`);
  }
  return value as string[];
}


// The advertised inputSchema is the contract, enforced here before
// any tool runs: unknown arguments, missing required arguments,
// wrong types, values outside an enum, non-integer or out-of-range
// numbers and wrong-shape optionals are refused with a message
// naming the argument, instead of being silently ignored or
// crashing inside a service. Nested free-form objects (output,
// schema) are checked as objects only; their own parsers validate
// the inside.
interface SchemaNode {
  type?: string;
  enum?: readonly string[];
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  items?: SchemaNode;
  properties?: Record<string, SchemaNode>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateValue(name: string, value: unknown, schema: SchemaNode): void {
  if (schema.enum && !(typeof value === 'string' && schema.enum.includes(value))) {
    fail(`The ${name} argument must be one of ${schema.enum.join(', ')}. Got ${JSON.stringify(value)}.`);
  }
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string' || value.length === 0) {
        fail(`The ${name} argument must be a non-empty string.`);
      }
      return;
    case 'boolean':
      if (typeof value !== 'boolean') fail(`The ${name} argument must be true or false.`);
      return;
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        fail(`The ${name} argument must be a number.`);
      }
      if (schema.type === 'integer' && !Number.isInteger(value)) {
        fail(`The ${name} argument must be a whole number. Got ${value}.`);
      }
      if (
        (schema.minimum !== undefined && (value as number) < schema.minimum) ||
        (schema.maximum !== undefined && (value as number) > schema.maximum)
      ) {
        fail(
          `The ${name} argument must be from ${schema.minimum ?? '-infinity'} to ${schema.maximum ?? 'infinity'}. Got ${value}.`,
        );
      }
      return;
    }
    case 'array': {
      if (!Array.isArray(value)) fail(`The ${name} argument must be a list.`);
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        fail(`The ${name} argument must hold at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}.`);
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        fail(`The ${name} argument must hold at most ${schema.maxItems} items.`);
      }
      if (schema.items) {
        value.forEach((entry, index) => validateValue(`${name}[${index}]`, entry, schema.items as SchemaNode));
      }
      return;
    }
    case 'object':
      if (!isPlainObject(value)) fail(`The ${name} argument must be an object.`);
      return;
    default:
      return;
  }
}

function validateToolArgs(toolName: string, args: Record<string, unknown>): void {
  const tool = MCP_TOOLS.find((entry) => entry.name === toolName);
  if (!tool) return; // The unknown-tool error below names the tools.
  const schema = tool.inputSchema as unknown as SchemaNode;
  const properties = schema.properties ?? {};
  const unknown = Object.keys(args).filter((key) => !(key in properties));
  if (unknown.length > 0) {
    const takes = Object.keys(properties);
    fail(
      `Unknown argument${unknown.length === 1 ? '' : 's'} for the ${toolName} tool: ${unknown.join(', ')}. ` +
        (takes.length > 0 ? `The ${toolName} tool takes: ${takes.join(', ')}.` : `The ${toolName} tool takes no arguments.`),
    );
  }
  for (const required of schema.required ?? []) {
    if (args[required] === undefined || args[required] === null) {
      fail(`The ${required} argument is required for the ${toolName} tool.`);
    }
  }
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) validateValue(key, value, properties[key] as SchemaNode);
  }
}

const urlProperty = { type: 'string', description: 'The full URL of the page.' };

export const MCP_TOOLS = [
  {
    name: 'scrape',
    description:
      'Fetch one web page and return it as clean markdown with its metadata, a quality score and a token receipt.',
    inputSchema: {
      type: 'object',
      properties: {
        url: urlProperty,
        includeScreenshot: {
          type: 'boolean',
          description: 'Also render the page and include a screenshot (needs the browser renderer).',
        },
        preset: {
          type: 'string',
          enum: ['reader', 'index', 'research', 'agent'],
          description: 'A named output preset. The presets tool lists what each fills.',
        },
        privacyMode: { type: 'boolean', description: 'Include the privacy network log.' },
        includeHtml: { type: 'boolean', description: 'Include the raw HTML.' },
        includeEmbeddings: { type: 'boolean', description: 'Embed the markdown when an embeddings endpoint is configured.' },
        transcribeMedia: { type: 'boolean', description: 'Transcribe audio and video embedded in the page.' },
        targetSelectors: { type: 'array', items: { type: 'string' }, description: 'Keep only these CSS selectors.' },
        removeSelectors: { type: 'array', items: { type: 'string' }, description: 'Remove these CSS selectors.' },
        userAgent: { type: 'string', description: 'User agent to send for this scrape.' },
        locale: { type: 'string', description: 'Locale tag, for example en-GB.' },
        timezoneId: { type: 'string', description: 'IANA time zone name, for example Asia/Kolkata.' },
        output: {
          type: 'object',
          description: 'Output shaping: format, fitMarkdown, chunking, tokenBudget, retention, markdownStyle.',
          additionalProperties: true,
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'extract',
    description:
      'Fetch one web page and extract structured fields from it. The schema is an object of the form {"type": "object", "fields": {"title": {"type": "string"}}}; field types are string, number, boolean, array (with an items type of string, number or boolean) and object (with its own nested fields).',
    inputSchema: {
      type: 'object',
      properties: {
        url: urlProperty,
        schema: {
          type: 'object',
          description: 'The extraction schema, in the form the extract endpoint accepts.',
          additionalProperties: true,
        },
      },
      required: ['url', 'schema'],
      additionalProperties: false,
    },
  },
  {
    name: 'crawl_start',
    description:
      'Start a crawl from a seed page and return the job ID immediately. Read it back with crawl_status.',
    inputSchema: {
      type: 'object',
      properties: {
        url: urlProperty,
        maxPages: { type: 'integer', minimum: 1, maximum: 100000, description: 'Capped by the operator setting PAGEGLEAN_CRAWL_MAX_PAGES (default 1000).' },
        maxDepth: { type: 'integer', minimum: 0, maximum: 10 },
        strategy: { type: 'string', enum: ['bfs', 'dfs', 'best-first', 'adaptive'], description: 'Frontier order. Adaptive needs a goal.' },
        goal: { type: 'string', description: 'Plain-language goal; relevant pages are visited first.' },
        allowExternalLinks: { type: 'boolean' },
        autoTag: { type: 'boolean' },
        includePatterns: { type: 'array', items: { type: 'string' } },
        excludePatterns: { type: 'array', items: { type: 'string' } },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'crawl_status',
    description: 'Read the status and, when finished, the results of a crawl started with crawl_start.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'The job ID returned by crawl_start.' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'map',
    description: "List a site's URLs from its sitemap and a link walk, without scraping them.",
    inputSchema: {
      type: 'object',
      properties: {
        url: urlProperty,
        limit: { type: 'integer', minimum: 1, maximum: 5000 },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'search',
    description: 'Search the web and return the results with their pages scraped to markdown.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The search query.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'At most 10 with full page content; up to 50 with snippetOnly.' },
        provider: { type: 'string', enum: ['auto', 'bing', 'brave', 'tavily', 'exa'] },
        mode: { type: 'string', enum: ['web', 'news', 'images'] },
        site: { type: 'string' },
        language: { type: 'string' },
        country: { type: 'string' },
        freshness: { type: 'string', enum: ['day', 'week', 'month', 'year'] },
        snippetOnly: { type: 'boolean' },
        apiKey: { type: 'string', description: 'A caller key for the named provider (brave, tavily or exa), for this search only. Sent only to that provider.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'batch_start',
    description: 'Start a batch scrape of a list of pages and return the job ID. Read it back with batch_status.',
    inputSchema: {
      type: 'object',
      properties: {
        urls: { type: 'array', items: urlProperty, minItems: 1, maxItems: 50 },
      },
      required: ['urls'],
      additionalProperties: false,
    },
  },
  {
    name: 'batch_status',
    description: 'Read the status and, when finished, the results of a batch started with batch_start.',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string' } },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'compare',
    description: 'Run one extraction schema across several pages and line the values up field by field.',
    inputSchema: {
      type: 'object',
      properties: {
        urls: { type: 'array', items: urlProperty, minItems: 2, maxItems: 10 },
        schema: { type: 'object', additionalProperties: true },
      },
      required: ['urls', 'schema'],
      additionalProperties: false,
    },
  },
  {
    name: 'infer_schema',
    description: 'Infer an extraction schema from a page structured data (JSON-LD, microdata, labelled fields).',
    inputSchema: {
      type: 'object',
      properties: { url: urlProperty },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'parse',
    description: 'Parse text or HTML content (or base64 file bytes) into clean markdown, as the parse endpoint does.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'A remote file address to fetch through the guarded fetcher and parse, instead of sending content.' },
        content: { type: 'string', description: 'The file content as text. Use contentBase64 for binary files such as PDF.' },
        contentBase64: { type: 'string', description: 'The file bytes, base64 encoded.' },
        filename: { type: 'string' },
        contentType: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'entities',
    description: 'Group extraction values that name the same entity under one canonical spelling.',
    inputSchema: {
      type: 'object',
      properties: {
        extractions: {
          type: 'array',
          minItems: 1,
          items: { type: 'object', additionalProperties: true },
          description: 'Extraction results, each an object with a data map and an optional url.',
        },
      },
      required: ['extractions'],
      additionalProperties: false,
    },
  },
  {
    name: 'recipes_list',
    description: 'List the saved per-site extraction recipes.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'monitors_list',
    description: 'List the page monitors on this server.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'schedules_list',
    description: 'List the schedules on this server.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'snapshots_list',
    description: 'List stored snapshots in the archive, newest first.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 500 } },
      additionalProperties: false,
    },
  },
  {
    name: 'jobs_list',
    description: 'List crawl and batch jobs in this MCP process, newest first.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'presets',
    description: 'List the four scrape presets and the output options each one fills.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'crawl_script',
    description:
      'Return the standalone scraper script repeating a crawl started with crawl_start: one dependency-free Node file, no key or webhook secret in it.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'The job ID returned by crawl_start.' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'speech',
    description:
      'Turn text into speech audio through the speech endpoint the operator configured, returned base64 encoded. Answers with the plain configuration message when no endpoint is configured; PageGlean ships no voice of its own.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The words to speak.' },
        voice: { type: 'string' },
        format: { type: 'string', enum: ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'] },
        speed: { type: 'number', minimum: 0.25, maximum: 4 },
        model: { type: 'string', description: 'A model name on the operator configured endpoint.' },
        apiKey: { type: 'string', description: 'A caller key for the operator configured speech endpoint, for this request only.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'usage_summary',
    description: 'Add up token numbers from scrape, job or search results. A cost estimate appears only when pricePerThousandTokens is supplied.',
    inputSchema: {
      type: 'object',
      properties: {
        results: { description: 'One result object, or a list of them.' },
        pricePerThousandTokens: { type: 'number', minimum: 0 },
      },
      required: ['results'],
      additionalProperties: false,
    },
  },
] as const;

type ToolName = (typeof MCP_TOOLS)[number]['name'];

class McpServer {
  private readonly scrapeService: ScrapeService;
  private readonly extractService: ExtractService;
  private readonly mapService: MapService;
  private readonly searchService: SearchService;
  private readonly jobStore: JobStore;
  private readonly jobRunner: JobRunner;
  private readonly snapshots: SnapshotStore | null;
  private readonly recipes: RecipeStore;
  private readonly monitorStore: MonitorStore;

  constructor(private readonly config: AppConfig) {
    const snapshots = config.snapshotsEnabled
      ? new SnapshotStore(path.resolve(config.dataDir, 'snapshots'), config.snapshotMaxBytes)
      : null;
    this.snapshots = snapshots;
    this.scrapeService = new ScrapeService(config, snapshots ?? undefined);
    const recipes = new RecipeStore(path.resolve(config.dataDir));
    this.recipes = recipes;
    this.monitorStore = new MonitorStore(path.resolve(config.dataDir));
    this.extractService = new ExtractService(config, this.scrapeService, snapshots, recipes);
    this.mapService = new MapService(config);
    this.searchService = new SearchService(config, this.scrapeService);
    this.jobStore = new JobStore(config.jobTtlMs, config.maxStoredJobs);
    this.jobRunner = new JobRunner(config.maxConcurrentJobs, 20);
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    validateToolArgs(name, args);
    switch (name as ToolName) {
      case 'scrape': {
        const url = requireString(args, 'url');
        return this.scrapeService.scrape(url, {
          includeScreenshot: optionalBoolean(args, 'includeScreenshot'),
          privacyMode: optionalBoolean(args, 'privacyMode'),
          includeHtml: optionalBoolean(args, 'includeHtml'),
          includeEmbeddings: optionalBoolean(args, 'includeEmbeddings'),
          transcribeMedia: optionalBoolean(args, 'transcribeMedia'),
          preset: optionalString(args, 'preset') as never,
          targetSelectors: Array.isArray(args.targetSelectors)
            ? stringList(args, 'targetSelectors', 16)
            : undefined,
          removeSelectors: Array.isArray(args.removeSelectors)
            ? stringList(args, 'removeSelectors', 16)
            : undefined,
          userAgent: optionalString(args, 'userAgent'),
          locale: optionalString(args, 'locale'),
          timezoneId: optionalString(args, 'timezoneId'),
          output:
            args.output !== null && typeof args.output === 'object'
              ? (args.output as never)
              : undefined,
        });
      }
      case 'extract': {
        const url = requireString(args, 'url');
        // parseExtractionSchema throws a ScrapeError with a
        // caller-readable message on any problem.
        const schema = parseExtractionSchema(args.schema);
        return this.extractService.extractFromUrl(url, schema);
      }
      case 'crawl_start': {
        const url = requireString(args, 'url');
        try {
          new URL(url);
        } catch {
          fail('That does not parse as a URL. Send a full web address, for example https://example.com/.');
        }
        const maxPages = optionalNumber(args, 'maxPages') ?? 10;
        if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > this.config.crawlMaxPages) {
          fail(
            `maxPages must be a whole number from 1 to ${this.config.crawlMaxPages}, the operator cap (PAGEGLEAN_CRAWL_MAX_PAGES).`,
          );
        }
        const maxDepth = optionalNumber(args, 'maxDepth') ?? 2;
        const strategy = optionalString(args, 'strategy');
        if (
          strategy !== undefined &&
          !['bfs', 'dfs', 'best-first', 'adaptive'].includes(strategy)
        ) {
          fail('strategy must be bfs, dfs, best-first or adaptive.');
        }
        if (strategy === 'adaptive' && !optionalString(args, 'goal')) {
          fail('The adaptive strategy needs a goal to judge relevance against. Send a goal, or choose bfs, dfs or best-first.');
        }
        const crawlOptions: CrawlOptions = {
          maxPages,
          maxDepth,
          includePatterns: Array.isArray(args.includePatterns)
            ? stringList(args, 'includePatterns', 10)
            : [],
          excludePatterns: Array.isArray(args.excludePatterns)
            ? stringList(args, 'excludePatterns', 10)
            : [],
          allowExternalLinks: optionalBoolean(args, 'allowExternalLinks') ?? false,
          goal: optionalString(args, 'goal'),
          autoTag: optionalBoolean(args, 'autoTag') ?? false,
          ...(strategy ? { strategy: strategy as CrawlOptions['strategy'] } : {}),
        };
        const job = this.jobStore.create('crawl', url);
        // The saved request is what crawl_script exports from.
        job.request = {
          kind: 'crawl',
          url,
          options: crawlOptions as unknown as Record<string, unknown>,
        };
        this.jobRunner.submit(job, async (running) => {
          await runCrawl(running, this.scrapeService, this.config, url, crawlOptions);
        });
        return { jobId: job.id, status: job.status };
      }
      case 'crawl_status': {
        const jobId = requireString(args, 'jobId');
        const job = this.jobStore.get(jobId, 'crawl');
        if (!job) fail(`No crawl job with the ID ${jobId} exists in this server process. Jobs live in memory and end with the process.`);
        return {
          ...summarizeJob(job),
          ...(job.status === 'done' || job.status === 'failed' || job.status === 'cancelled'
            ? { pages: job.pages, failures: job.failures }
            : {}),
        };
      }
      case 'map': {
        const url = requireString(args, 'url');
        const limit = optionalNumber(args, 'limit');
        return this.mapService.map(url, limit ?? 1000);
      }
      case 'search': {
        const query = requireString(args, 'query');
        const limit = optionalNumber(args, 'limit');
        return this.searchService.search(query, limit ?? 5, null, {
          provider: optionalString(args, 'provider') as never,
          mode: optionalString(args, 'mode') as never,
          site: optionalString(args, 'site'),
          language: optionalString(args, 'language'),
          country: optionalString(args, 'country'),
          freshness: optionalString(args, 'freshness') as never,
          snippetOnly: optionalBoolean(args, 'snippetOnly'),
          apiKey: optionalString(args, 'apiKey'),
        });
      }
      case 'batch_start': {
        const urls = stringList(args, 'urls', 50);
        for (const entry of urls) {
          try {
            new URL(entry);
          } catch {
            fail('That does not parse as a URL. Send full web addresses, for example https://example.com/.');
          }
        }
        const job = this.jobStore.create('batch', urls[0]);
        this.jobRunner.submit(job, async (running) => {
          await runBatch(running, this.scrapeService, urls, undefined);
        });
        return { jobId: job.id, status: job.status };
      }
      case 'batch_status': {
        const jobId = requireString(args, 'jobId');
        const job = this.jobStore.get(jobId, 'batch');
        if (!job) fail(`No batch job with the ID ${jobId} exists in this server process. Jobs live in memory and end with the process.`);
        return {
          ...summarizeJob(job),
          ...(job.status === 'done' || job.status === 'failed' || job.status === 'cancelled'
            ? { pages: job.pages, failures: job.failures }
            : {}),
        };
      }
      case 'compare': {
        const urls = stringList(args, 'urls', 10);
        if (urls.length < 2) fail('The compare tool needs at least two URLs.');
        const schema = parseExtractionSchema(args.schema);
        return this.extractService.compare(urls, schema);
      }
      case 'infer_schema': {
        const url = requireString(args, 'url');
        const internal = await this.scrapeService.scrapeInternal(url, {});
        const schema = inferSchemaFromHtml(internal.html);
        if (!schema) {
          fail('No structured data was found on the page to infer a schema from. Inference reads JSON-LD, microdata, definition lists and two-column tables.');
        }
        return { url, finalUrl: internal.result.finalUrl, schema, schemaSource: 'deterministic' };
      }
      case 'parse': {
        const sources = ['url', 'content', 'contentBase64'].filter(
          (key) => args[key] !== undefined,
        );
        if (sources.length > 1) {
          fail(
            `Send only one of url, content and contentBase64 to the parse tool, not ${sources.join(' and ')} together. The other input would be silently discarded.`,
          );
        }
        if (sources.length === 0) {
          fail('Send one of url (a remote file address), content (the file as text) or contentBase64 (the file bytes, base64 encoded).');
        }
        const filename = optionalString(args, 'filename');
        const contentType = optionalString(args, 'contentType');
        const remoteUrl = optionalString(args, 'url');
        if (remoteUrl) return parseRemoteUrl(remoteUrl, this.config, { filename, contentType });
        let data: Buffer;
        if (typeof args.contentBase64 === 'string') {
          const compact = args.contentBase64.replace(/\s+/g, '');
          const wellFormed =
            /^[A-Za-z0-9+/]+={0,2}$/.test(compact) &&
            compact.length % 4 !== 1 &&
            (!compact.includes('=') || compact.length % 4 === 0);
          data = wellFormed ? Buffer.from(compact, 'base64') : Buffer.alloc(0);
          const canonical = data.toString('base64').replace(/=+$/, '');
          if (!wellFormed || data.length === 0 || canonical !== compact.replace(/=+$/, '')) {
            fail('The contentBase64 argument is not valid base64. Send the file bytes base64 encoded, or send text in the content argument instead.');
          }
        } else {
          data = Buffer.from(args.content as string, 'utf8');
        }
        if (data.length > this.config.parseMaxBytes) {
          fail(`The file is larger than the ${Math.round(this.config.parseMaxBytes / (1024 * 1024))} MB parse limit. Send a smaller file.`);
        }
        return parseFile(data, { filename, contentType });
      }
      case 'entities': {
        if (!Array.isArray(args.extractions) || args.extractions.length === 0) {
          fail('The extractions argument must be a list of extraction results.');
        }
        return groupEntities(args.extractions as never);
      }
      case 'recipes_list': {
        const recipes = await this.recipes.list();
        return { recipes, count: recipes.length };
      }
      case 'monitors_list': {
        const monitors = await this.monitorStore.listMonitors();
        return { monitors, count: monitors.length };
      }
      case 'schedules_list': {
        const schedules = await this.monitorStore.listSchedules();
        return { schedules, count: schedules.length };
      }
      case 'snapshots_list': {
        if (!this.snapshots) {
          return { snapshots: [], count: 0, note: 'The snapshot archive is turned off on this server.' };
        }
        const limit = optionalNumber(args, 'limit') ?? 100;
        const snapshots = await this.snapshots.list(Math.min(500, Math.max(1, Math.floor(limit))));
        return { snapshots, count: snapshots.length };
      }
      case 'jobs_list': {
        const jobs = this.jobStore.list().map(summarizeJob);
        return { jobs, count: jobs.length };
      }
      case 'presets':
        return { presets: SCRAPE_PRESETS };
      case 'crawl_script': {
        const jobId = requireString(args, 'jobId');
        const job = this.jobStore.get(jobId, 'crawl');
        if (!job) fail(`No crawl job with the ID ${jobId} exists in this server process. Jobs live in memory and end with the process.`);
        if (job.request?.kind !== 'crawl') {
          fail('No saved request was kept for this crawl, so no script can be generated from it. Start the crawl again and export its script.');
        }
        return {
          jobId,
          filename: 'pageglean-crawl.mjs',
          script: generateScraperScript({
            url: job.request.url,
            options: job.request.options as unknown as CrawlOptions,
          }),
        };
      }
      case 'speech': {
        const text = requireString(args, 'text');
        const format = optionalString(args, 'format');
        if (format !== undefined && !['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'].includes(format)) {
          fail('format must be mp3, opus, aac, flac, wav or pcm.');
        }
        const result = await synthesizeSpeech(this.config, {
          text,
          voice: optionalString(args, 'voice'),
          format: format as SpeechFormat | undefined,
          speed: optionalNumber(args, 'speed'),
          model: optionalString(args, 'model'),
          apiKey: optionalString(args, 'apiKey'),
        });
        return {
          audioBase64: result.audio.toString('base64'),
          bytes: result.audio.length,
          format: result.format,
          contentType: result.contentType,
          model: result.model,
          voice: result.voice,
        };
      }
      case 'usage_summary': {
        const results = args.results;
        if (
          results === undefined ||
          results === null ||
          (typeof results !== 'object' && !Array.isArray(results)) ||
          (Array.isArray(results) &&
            results.some((entry) => !isPlainObject(entry)))
        ) {
          fail('The results argument is required and must be one result object or a list of result objects, as scrape, job and search results are returned.');
        }
        return summarizeUsage(results, optionalNumber(args, 'pricePerThousandTokens'));
      }
      default:
        fail(`Unknown tool: ${name}. The tools are ${MCP_TOOLS.map((tool) => tool.name).join(', ')}.`);
    }
  }

  async handle(request: unknown): Promise<Record<string, unknown> | null> {
    const invalid = (id: string | number | null, message: string): Record<string, unknown> => ({
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message },
    });
    // A line that is valid JSON but not a JSON-RPC request object
    // (null, a number, a string, a batch array) is an invalid
    // request with a -32600 answer, never a crash and never silence.
    if (!isPlainObject(request)) {
      return invalid(null, 'Invalid request: each line must be a JSON-RPC request object.');
    }
    const rawId = 'id' in request ? request.id : undefined;
    const idValid =
      typeof rawId === 'string' || (typeof rawId === 'number' && Number.isFinite(rawId));
    if (request.jsonrpc !== '2.0') {
      return invalid(
        idValid ? (rawId as string | number) : null,
        'Invalid request: the jsonrpc field must be "2.0".',
      );
    }
    if (typeof request.method !== 'string' || request.method.length === 0) {
      return invalid(
        idValid ? (rawId as string | number) : null,
        'Invalid request: the method field must be a non-empty string.',
      );
    }
    if ('id' in request && !idValid) {
      return invalid(
        null,
        'Invalid request: the id must be a string or a number. Notifications leave the id out entirely.',
      );
    }
    if (rawId === undefined) {
      // A notification: nothing to answer, and nothing to execute.
      return null;
    }
    const id = rawId as string | number;
    const method = request.method;
    const params = request.params;
    const reply = (result: unknown): Record<string, unknown> => ({ jsonrpc: '2.0', id, result });
    const replyError = (code: number, message: string): Record<string, unknown> => ({
      jsonrpc: '2.0',
      id,
      error: { code, message },
    });
    if (params !== undefined && !isPlainObject(params)) {
      return replyError(-32602, 'Invalid params: params must be an object.');
    }
    switch (method) {
      case 'initialize': {
        const wanted = params?.protocolVersion;
        return reply({
          protocolVersion:
            typeof wanted === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(wanted)
              ? wanted
              : PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'pageglean', version: VERSION },
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: MCP_TOOLS });
      case 'tools/call': {
        const name = params?.name;
        if (typeof name !== 'string' || name.length === 0) {
          return replyError(-32602, 'Invalid params: tools/call needs the tool name as a string in params.name.');
        }
        if (params?.arguments !== undefined && !isPlainObject(params.arguments)) {
          return replyError(
            -32602,
            'Invalid params: params.arguments must be an object holding the tool arguments.',
          );
        }
        const args = (params?.arguments ?? {}) as Record<string, unknown>;
        try {
          const result = await this.callTool(name, args);
          return reply({
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: false,
          });
        } catch (error) {
          const message =
            error instanceof ScrapeError
              ? error.message
              : 'The tool call failed inside PageGlean. The server log has the detail.';
          if (!(error instanceof ScrapeError)) {
            process.stderr.write(
              `pageglean-mcp: tool ${name} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
            );
          }
          return reply({
            content: [{ type: 'text', text: message }],
            isError: true,
          });
        }
      }
      default:
        return replyError(-32601, `Method not found: ${method}`);
    }
  }
}

function main(): void {
  let config: AppConfig;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`pageglean-mcp: ${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
  const server = new McpServer(config);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain: Promise<void> = Promise.resolve();
  lines.on('line', (line) => {
    const trimmed = line.trim();
    if (trimmed === '') return;
    chain = chain.then(async () => {
      let request: JsonRpcRequest;
      try {
        request = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: the line was not valid JSON.' } })}\n`,
        );
        return;
      }
      let response: Record<string, unknown> | null;
      try {
        response = await server.handle(request);
      } catch (error) {
        // One bad line must never take the server down for the rest
        // of the session.
        process.stderr.write(
          `pageglean-mcp: request failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
        );
        const rawId =
          request !== null && typeof request === 'object' && !Array.isArray(request)
            ? (request as JsonRpcRequest).id
            : null;
        response = {
          jsonrpc: '2.0',
          id: typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null,
          error: { code: -32603, message: 'Internal error: the request could not be handled.' },
        };
      }
      if (response !== null) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    });
  });
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main();
}
