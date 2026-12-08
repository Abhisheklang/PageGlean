#!/usr/bin/env node
// PageGlean as an MCP server: the scrape, extract, crawl, map and
// search tools over stdio, for MCP clients (editors and agent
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

const PROTOCOL_VERSION = '2025-03-26';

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
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'extract',
    description:
      'Fetch one web page and extract structured fields from it. The schema is an object of the form {"type": "object", "fields": {"title": {"type": "string"}}}; field types are string, integer, number, boolean and array of string.',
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
        maxPages: { type: 'integer', minimum: 1, maximum: 100 },
        maxDepth: { type: 'integer', minimum: 0, maximum: 5 },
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
        limit: { type: 'integer', minimum: 1, maximum: 10 },
      },
      required: ['query'],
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

  constructor(private readonly config: AppConfig) {
    const snapshots = config.snapshotsEnabled
      ? new SnapshotStore(path.resolve(config.dataDir, 'snapshots'), config.snapshotMaxBytes)
      : null;
    this.scrapeService = new ScrapeService(config, snapshots ?? undefined);
    const recipes = new RecipeStore(path.resolve(config.dataDir));
    this.extractService = new ExtractService(config, this.scrapeService, snapshots, recipes);
    this.mapService = new MapService(config);
    this.searchService = new SearchService(config, this.scrapeService);
    this.jobStore = new JobStore(config.jobTtlMs, config.maxStoredJobs);
    this.jobRunner = new JobRunner(config.maxConcurrentJobs, 20);
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name as ToolName) {
      case 'scrape': {
        const url = requireString(args, 'url');
        return this.scrapeService.scrape(url, {
          includeScreenshot: optionalBoolean(args, 'includeScreenshot'),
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
        const maxPages = optionalNumber(args, 'maxPages');
        const maxDepth = optionalNumber(args, 'maxDepth');
        const job = this.jobStore.create('crawl', url);
        this.jobRunner.submit(job, async (running) => {
          await runCrawl(running, this.scrapeService, this.config, url, {
            maxPages: maxPages ?? 10,
            maxDepth: maxDepth ?? 2,
            includePatterns: [],
            excludePatterns: [],
            allowExternalLinks: false,
          });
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
        return this.searchService.search(query, limit ?? 5);
      }
      default:
        fail(`Unknown tool: ${name}. The tools are ${MCP_TOOLS.map((tool) => tool.name).join(', ')}.`);
    }
  }

  async handle(request: JsonRpcRequest): Promise<Record<string, unknown> | null> {
    const { id, method, params } = request;
    if (id === undefined || id === null) {
      // A notification: nothing to answer.
      return null;
    }
    const reply = (result: unknown): Record<string, unknown> => ({ jsonrpc: '2.0', id, result });
    const replyError = (code: number, message: string): Record<string, unknown> => ({
      jsonrpc: '2.0',
      id,
      error: { code, message },
    });
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion:
            typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'pageglean', version: VERSION },
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: MCP_TOOLS });
      case 'tools/call': {
        const name = typeof params?.name === 'string' ? params.name : '';
        const args =
          params?.arguments !== null && typeof params?.arguments === 'object'
            ? (params.arguments as Record<string, unknown>)
            : {};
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
        return replyError(-32601, `Method not found: ${String(method ?? '')}`);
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
      const response = await server.handle(request);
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
