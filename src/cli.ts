#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCRAPE_PRESETS, scrapePreset } from './distribution/presets.js';
import { summarizeUsage } from './distribution/usage.js';

// The PageGlean command line. The commands are thin clients for a
// running server: each one sends the same request the API documents,
// and prints the part of the answer a person would pipe into another
// tool (a scrape's markdown, a map's URL list, an extraction's data).
// The server address comes from --server, then PAGEGLEAN_URL, then
// http://localhost:3000. When the server requires keys, the key comes
// from PAGEGLEAN_API_KEY only; a key is never accepted as a flag,
// because flags end up in shell history and process lists.
//
// Exit codes: 0 when the command did its work, 1 when the server
// refused or could not be reached, 2 when the command line itself is
// wrong (an unknown command or flag, a missing argument, a schema
// that is not JSON). Errors go to stderr; stdout carries only the
// result.

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  pollDelayMs?: number;
  pollTimeoutMs?: number;
}

class UsageError extends Error {}
class RequestError extends Error {}

const GENERAL_USAGE = `PageGlean command line

Usage:
  pageglean scrape <url> [--preset <name>] [--citations] [--privacy] [--html]
                         [--screenshot] [--embeddings] [--transcribe-media]
                         [--target <selector>] [--remove <selector>]
                         [--exclude-tag <tag>] [--header "Name: value"]
                         [--user-agent <text>] [--locale <tag>]
                         [--timezone <name>] [--wait-selector <selector>]
                         [--format <name>] [--fit] [--chunk-tokens <n>]
                         [--token-budget <n>] [--cache <mode>]
                         [--set <field>=<json>] [--json]
  pageglean read <url>
  pageglean crawl <url> [--max-pages <n>] [--max-depth <n>] [--goal <words>]
                        [--strategy <name>] [--external] [--auto-tag]
                        [--include <pattern>] [--exclude <pattern>]
                        [--budget-tokens <n>] [--budget-ms <n>] [--json]
  pageglean crawl-script <job-id>
  pageglean batch <url...> | batch --file <file> [--json]
  pageglean map <url> [--limit <n>] [--json]
  pageglean extract <url> (--schema <json> | --schema-file <file> | --fields <list>)
                          [--verify] [--citations] [--embeddings] [--json]
  pageglean compare <url> <url>... (--schema <json> | --schema-file <file>) [--json]
  pageglean infer <url> [--json]
  pageglean ask <words...> (--crawl-job <id> | --snapshots <id,id,...>) [--json]
  pageglean entities --file <file> [--json]
  pageglean search <words...> [--limit <n>] [--provider <name>]
                              [--mode <name>] [--snippet-only] [--json]
  pageglean parse <file> [--json]
  pageglean speech <words...> --out <file> [--voice <name>] [--format <name>]
  pageglean speech --file <text-file> --out <file> [--voice <name>]
  pageglean jobs | snapshots [--limit <n>] | snapshot <id> [--html]
  pageglean recipes | recipe <host>
  pageglean monitors | monitor-check <id> | schedules | schedule-run <id>
  pageglean export-quarry (--job <id> | --snapshots <id,id,...>)
  pageglean health | config | metrics | presets
  pageglean usage <file> [--price-per-1k <amount>]
  pageglean serve

The commands talk to a PageGlean server. The server address comes from
--server, then the PAGEGLEAN_URL environment variable, then
http://localhost:3000. When the server requires an API key, set
PAGEGLEAN_API_KEY in the environment.

serve starts the server in this process, configured by the same
environment variables as npm start.
`;

const COMMAND_USAGE: Record<string, string> = {
  scrape:
    'Usage: pageglean scrape <url> [--preset reader|index|research|agent] [options] [--json]\n\nPrints the page as clean markdown. A preset fills output options on the server (pageglean presets lists them); options set beside it win. Page controls: --target and --remove take CSS selectors and may repeat, --exclude-tag drops a tag, --header "Name: value" may repeat, and --user-agent, --locale, --timezone and --wait-selector shape the fetch. Output controls: --format (markdown, citations, frontmatter, plain, csv, xml, warc), --fit, --chunk-tokens, --token-budget, --cache (default, bypass, serve, freshness), --citations, --privacy, --html, --screenshot, --embeddings and --transcribe-media. --set field=json sends any other documented scrape field, for example --set \'"includeIframes":true\' written as --set includeIframes=true. With --json, prints the whole scrape result.',
  read: 'Usage: pageglean read <url>\n\nReads the page through the prefix route GET /read/<address> and prints markdown with a short front matter block.',
  crawl:
    'Usage: pageglean crawl <url> [--max-pages <n>] [--max-depth <n>] [--goal <words>] [--strategy bfs|dfs|best-first|adaptive] [--external] [--auto-tag] [--include <pattern>] [--exclude <pattern>] [--budget-tokens <n>] [--budget-ms <n>] [--json]\n\nStarts a crawl, waits for it to finish, and prints each page\'s markdown. With --json, prints the whole results object.',
  'crawl-script':
    'Usage: pageglean crawl-script <job-id>\n\nPrints the standalone scraper script for a crawl job (GET /api/crawl/{id}/script): one dependency-free Node file repeating the crawl with plain fetch. Save it with shell redirection, for example pageglean crawl-script <id> > crawl.mjs.',
  batch:
    'Usage: pageglean batch <url...> | pageglean batch --file <file> [--json]\n\nScrapes the listed pages as one job, waits, and prints each page\'s markdown. --file reads one address per line. With --json, prints the whole results object.',
  map: 'Usage: pageglean map <url> [--limit <n>] [--json]\n\nPrints the site\'s URLs, one per line. With --json, prints the whole map result.',
  extract:
    'Usage: pageglean extract <url> (--schema <json> | --schema-file <file> | --fields <list>) [--verify] [--citations] [--embeddings] [--json]\n\nPrints the extracted data as JSON. --fields takes plain-language field descriptions separated by commas, for example "the price, the rating". With --json, prints the whole extraction result.',
  compare:
    'Usage: pageglean compare <url> <url>... (--schema <json> | --schema-file <file>) [--json]\n\nRuns one schema across the pages and prints the comparison as JSON.',
  infer:
    'Usage: pageglean infer <url> [--json]\n\nInfers an extraction schema from the page and prints it as JSON.',
  ask: 'Usage: pageglean ask <words...> (--crawl-job <id> | --snapshots <id,id,...>) [--json]\n\nAnswers the question from a finished crawl or stored snapshots, with citations. Prints the answer and its passages; with --json, the whole result.',
  entities:
    'Usage: pageglean entities --file <file> [--json]\n\nGroups extraction values that name the same entity. The file holds a JSON list of extraction results, each an object with a data map and an optional url.',
  search:
    'Usage: pageglean search <words...> [--limit <n>] [--provider auto|bing|brave|tavily|exa] [--mode web|news|images] [--snippet-only] [--json]\n\nSearches and prints the full markdown of each result, or the hits alone with --snippet-only. With --json, prints the whole search result.',
  speech:
    'Usage: pageglean speech <words...> --out <file> [--voice <name>] [--format mp3|opus|aac|flac|wav|pcm] [--speed <n>]\n       pageglean speech --file <text-file> --out <file> [--voice <name>]\n\nTurns text into speech audio through the speech endpoint the server operator configured, and writes the audio to --out. The text comes from the words on the line or from --file. A caller provider key, when the operator set the endpoint without a key, comes from PAGEGLEAN_SPEECH_API_KEY in the environment, never from a flag. When no speech endpoint is configured the server answers 501 and says what to set.',
  parse:
    'Usage: pageglean parse <file> [--json]\n\nSends a file to the parse endpoint and prints its markdown. With --json, prints the whole parse result.',
  jobs: 'Usage: pageglean jobs\n\nLists the crawl and batch jobs on the server as JSON.',
  snapshots: 'Usage: pageglean snapshots [--limit <n>]\n\nLists the stored snapshots as JSON.',
  snapshot:
    'Usage: pageglean snapshot <id> [--html]\n\nPrints one stored snapshot as JSON, or its stored HTML with --html.',
  recipes: 'Usage: pageglean recipes\n\nLists the saved per-site extraction recipes as JSON.',
  recipe: 'Usage: pageglean recipe <host>\n\nPrints the recipe saved for one host as JSON.',
  monitors: 'Usage: pageglean monitors\n\nLists the page monitors as JSON.',
  'monitor-check': 'Usage: pageglean monitor-check <id>\n\nRuns one check of a monitor now and prints the change record as JSON.',
  schedules: 'Usage: pageglean schedules\n\nLists the schedules as JSON.',
  'schedule-run': 'Usage: pageglean schedule-run <id>\n\nRuns one schedule now and prints it as JSON.',
  'export-quarry':
    'Usage: pageglean export-quarry (--job <id> | --snapshots <id,id,...>)\n\nPrints the Quarry records for a finished job or stored snapshots as JSON Lines, one record per line.',
  health: 'Usage: pageglean health\n\nPrints whether the server answers.',
  config: 'Usage: pageglean config\n\nPrints the server configuration summary: provider and model names only.',
  metrics: 'Usage: pageglean metrics\n\nPrints the Prometheus text metrics from GET /metrics.',
  presets: 'Usage: pageglean presets\n\nLists the four scrape presets and the output options each one fills.',
  usage:
    'Usage: pageglean usage <file> [--price-per-1k <amount>]\n\nReads a saved scrape, job or search result (or a JSON list of them) from a file and prints the token accounting as JSON. A cost estimate appears only when --price-per-1k gives your own price per thousand tokens.',
  serve: 'Usage: pageglean serve\n\nStarts the PageGlean server in this process.',
};

interface ParsedArgs {
  positionals: string[];
  values: Map<string, string>;
  lists: Map<string, string[]>;
  flags: Set<string>;
  json: boolean;
}

function parseArgs(
  command: string,
  args: string[],
  valueFlags: string[],
  boolFlags: string[] = [],
  listFlags: string[] = [],
): ParsedArgs {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const flags = new Set<string>();
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const equals = arg.indexOf('=');
      const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
      if (equals === -1 && boolFlags.includes(name)) {
        flags.add(name);
        continue;
      }
      if (!valueFlags.includes(name) && !listFlags.includes(name)) {
        throw new UsageError(`Unknown flag --${name} for the ${command} command.`);
      }
      let value: string;
      if (equals !== -1) {
        value = arg.slice(equals + 1);
      } else {
        const next = args[index + 1];
        if (next === undefined || next.startsWith('--')) {
          throw new UsageError(`The --${name} flag needs a value.`);
        }
        value = next;
        index += 1;
      }
      if (listFlags.includes(name)) {
        const list = lists.get(name) ?? [];
        list.push(value);
        lists.set(name, list);
      } else {
        values.set(name, value);
      }
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      throw new UsageError(`Unknown flag ${arg} for the ${command} command.`);
    }
    positionals.push(arg);
  }
  return { positionals, values, lists, flags, json };
}

function intFlag(raw: string | undefined, flag: string, fallback: number, min = 1): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min) {
    throw new UsageError(`The --${flag} flag needs a whole number of at least ${min}. Got "${raw}".`);
  }
  return value;
}

function onePositional(command: string, parsed: ParsedArgs, what = 'a URL'): string {
  if (parsed.positionals.length === 0) {
    throw new UsageError(`The ${command} command needs ${what}.`);
  }
  if (parsed.positionals.length > 1) {
    throw new UsageError(`The ${command} command takes one ${what.replace(/^an? /, '')}. Got ${parsed.positionals.length}.`);
  }
  return parsed.positionals[0] as string;
}

interface Client {
  request: (path: string, method: 'GET' | 'POST' | 'DELETE', body?: unknown) => Promise<any>;
  requestText: (path: string) => Promise<string>;
  requestRaw: (path: string, data: Uint8Array, filename: string) => Promise<any>;
  requestBinary: (
    path: string,
    body: unknown,
    headers?: Record<string, string>,
  ) => Promise<{ bytes: Buffer; headers: Headers }>;
}

function makeClient(baseUrl: string, apiKey: string | undefined, fetchFn: typeof fetch): Client {
  const send = async (path: string, init: Record<string, unknown>): Promise<Response> => {
    try {
      return await fetchFn(`${baseUrl}${path}`, init as Parameters<typeof fetch>[1]);
    } catch {
      throw new RequestError(
        `The PageGlean server at ${baseUrl} could not be reached. Start the server first, or point PAGEGLEAN_URL at the address it is running on.`,
      );
    }
  };
  const auth = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  const failIfRefused = async (response: Response): Promise<string> => {
    const text = await response.text();
    if (!response.ok) {
      let message = `The server answered with status ${response.status}.`;
      try {
        const data = JSON.parse(text);
        if (data?.error && typeof data.error.message === 'string') message = data.error.message;
      } catch {
        // Keep the plain status message.
      }
      throw new RequestError(message);
    }
    return text;
  };
  return {
    request: async (path, method, body) => {
      const response = await send(path, {
        method,
        headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...auth },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await failIfRefused(response);
      return text ? JSON.parse(text) : null;
    },
    requestText: async (path) => {
      const response = await send(path, { method: 'GET', headers: { ...auth } });
      return failIfRefused(response);
    },
    requestBinary: async (path, body, extraHeaders = {}) => {
      const response = await send(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...auth, ...extraHeaders },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        await failIfRefused(response);
      }
      return { bytes: Buffer.from(await response.arrayBuffer()), headers: response.headers };
    },
    requestRaw: async (path, data, filename) => {
      const response = await send(path, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-filename': filename, ...auth },
        body: data,
      });
      const text = await failIfRefused(response);
      return text ? JSON.parse(text) : null;
    },
  };
}

async function waitForJob(
  client: Client,
  kind: 'crawl' | 'batch',
  id: string,
  io: CliIo,
): Promise<any> {
  const deadline = Date.now() + (io.pollTimeoutMs ?? 600_000);
  for (;;) {
    const summary = await client.request(`/api/${kind}/${id}`, 'GET');
    if (summary.status === 'done') {
      return client.request(`/api/${kind}/${id}/results`, 'GET');
    }
    if (summary.status === 'failed' || summary.status === 'cancelled') {
      throw new RequestError(
        summary.note ?? `The ${kind} job ended as ${summary.status} before it finished.`,
      );
    }
    if (Date.now() > deadline) {
      throw new RequestError(`The ${kind} job did not finish in time. Its ID is ${id}; the server keeps finished jobs for a limited time.`);
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, io.pollDelayMs ?? 500));
  }
}

function printJson(io: CliIo, value: unknown): void {
  io.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

function printMarkdown(io: CliIo, markdown: string): void {
  io.stdout(markdown.endsWith('\n') ? markdown : `${markdown}\n`);
}

function printJobPages(io: CliIo, results: any): void {
  for (const page of results.pages ?? []) printMarkdown(io, page.markdown ?? '');
  for (const failure of results.failures ?? []) {
    io.stderr(`Failed: ${failure.url}: ${failure.error}\n`);
  }
}

async function readJsonFile(file: string, what: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    throw new UsageError(`The ${what} file ${file} could not be read. Check the path and try again.`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageError(`The ${what} file ${file} does not hold valid JSON. Check the brackets and commas.`);
  }
}

async function schemaFromFlags(parsed: ParsedArgs, fieldsAllowed: boolean): Promise<Record<string, unknown>> {
  const given = ['schema', 'schema-file', ...(fieldsAllowed ? ['fields'] : [])].filter((flag) =>
    parsed.values.has(flag),
  );
  if (given.length !== 1) {
    throw new UsageError(
      fieldsAllowed
        ? 'Give exactly one of --schema, --schema-file or --fields.'
        : 'Give exactly one of --schema or --schema-file.',
    );
  }
  if (parsed.values.has('schema')) {
    try {
      return { schema: JSON.parse(parsed.values.get('schema') as string) };
    } catch {
      throw new UsageError('The --schema value is not valid JSON. Check the brackets and commas.');
    }
  }
  if (parsed.values.has('schema-file')) {
    return { schema: await readJsonFile(parsed.values.get('schema-file') as string, 'schema') };
  }
  const fields = (parsed.values.get('fields') as string)
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (fields.length === 0) {
    throw new UsageError('The --fields value names no fields. Separate the descriptions with commas.');
  }
  return { fields };
}

function scrapeBody(url: string, parsed: ParsedArgs): Record<string, unknown> {
  const body: Record<string, unknown> = { url };
  const preset = parsed.values.get('preset');
  if (preset !== undefined) {
    if (!scrapePreset(preset)) {
      throw new UsageError(
        `Unknown preset "${preset}". The presets are ${SCRAPE_PRESETS.map((entry) => entry.name).join(', ')}.`,
      );
    }
    body.preset = preset;
  }
  if (parsed.flags.has('transcribe-media')) body.transcribeMedia = true;
  if (parsed.flags.has('citations')) body.format = 'citations';
  if (parsed.flags.has('privacy')) body.privacyMode = true;
  if (parsed.flags.has('html')) body.includeHtml = true;
  if (parsed.flags.has('screenshot')) body.includeScreenshot = true;
  if (parsed.flags.has('embeddings')) body.includeEmbeddings = true;
  const target = parsed.lists.get('target');
  if (target) body.targetSelectors = target;
  const remove = parsed.lists.get('remove');
  if (remove) body.removeSelectors = remove;
  const excludeTag = parsed.lists.get('exclude-tag');
  if (excludeTag) body.excludedTags = excludeTag;
  const headerLines = parsed.lists.get('header');
  if (headerLines) {
    const headers: Record<string, string> = {};
    for (const line of headerLines) {
      const colon = line.indexOf(':');
      if (colon <= 0) {
        throw new UsageError(`The --header value "${line}" is not in "Name: value" form.`);
      }
      headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
    }
    body.headers = headers;
  }
  const simple: Array<[string, string]> = [
    ['user-agent', 'userAgent'],
    ['locale', 'locale'],
    ['timezone', 'timezoneId'],
  ];
  for (const [flag, field] of simple) {
    const value = parsed.values.get(flag);
    if (value !== undefined) body[field] = value;
  }
  const waitSelector = parsed.values.get('wait-selector');
  if (waitSelector !== undefined) body.waitFor = { selector: waitSelector };
  const output: Record<string, unknown> = {};
  const format = parsed.values.get('format');
  if (format !== undefined) output.format = format;
  if (parsed.flags.has('fit')) output.fitMarkdown = true;
  if (parsed.values.has('chunk-tokens')) {
    output.chunking = { maxTokens: intFlag(parsed.values.get('chunk-tokens'), 'chunk-tokens', 512, 25) };
  }
  if (parsed.values.has('token-budget')) {
    output.tokenBudget = {
      maxTokens: intFlag(parsed.values.get('token-budget'), 'token-budget', 4000),
      mode: 'truncate',
    };
  }
  if (Object.keys(output).length > 0) body.output = output;
  const cache = parsed.values.get('cache');
  if (cache !== undefined) body.cache = { mode: cache };
  for (const entry of parsed.lists.get('set') ?? []) {
    const equals = entry.indexOf('=');
    if (equals <= 0) {
      throw new UsageError(`The --set value "${entry}" is not in field=json form.`);
    }
    const field = entry.slice(0, equals);
    const raw = entry.slice(equals + 1);
    try {
      body[field] = JSON.parse(raw);
    } catch {
      body[field] = raw;
    }
  }
  return body;
}

async function runCommand(command: string, args: string[], client: Client, io: CliIo): Promise<void> {
  if (command === 'presets') {
    const parsed = parseArgs(command, args, []);
    if (parsed.positionals.length > 0) throw new UsageError('The presets command takes no arguments.');
    if (parsed.json) {
      printJson(io, SCRAPE_PRESETS);
    } else {
      for (const preset of SCRAPE_PRESETS) {
        io.stdout(`${preset.name}\n  ${preset.description}\n  Fills: ${preset.fills}\n`);
      }
    }
    return;
  }
  if (command === 'scrape') {
    const parsed = parseArgs(
      command,
      args,
      ['preset', 'user-agent', 'locale', 'timezone', 'wait-selector', 'format', 'chunk-tokens', 'token-budget', 'cache'],
      ['transcribe-media', 'citations', 'privacy', 'html', 'screenshot', 'embeddings', 'fit'],
      ['target', 'remove', 'exclude-tag', 'header', 'set'],
    );
    const url = onePositional(command, parsed);
    const result = await client.request('/api/scrape', 'POST', scrapeBody(url, parsed));
    if (parsed.json) printJson(io, result);
    else printMarkdown(io, result.markdown ?? result.output ?? '');
    return;
  }
  if (command === 'read') {
    const parsed = parseArgs(command, args, []);
    const url = onePositional(command, parsed);
    io.stdout(await client.requestText(`/read/${url}`));
    return;
  }
  if (command === 'crawl') {
    const parsed = parseArgs(
      command,
      args,
      ['max-pages', 'max-depth', 'goal', 'strategy', 'budget-tokens', 'budget-ms'],
      ['external', 'auto-tag'],
      ['include', 'exclude'],
    );
    const url = onePositional(command, parsed);
    const budget: Record<string, number> = {};
    if (parsed.values.has('budget-tokens')) {
      budget.maxTokens = intFlag(parsed.values.get('budget-tokens'), 'budget-tokens', 1);
    }
    if (parsed.values.has('budget-ms')) {
      budget.maxDurationMs = intFlag(parsed.values.get('budget-ms'), 'budget-ms', 1);
    }
    const started = await client.request('/api/crawl', 'POST', {
      url,
      maxPages: intFlag(parsed.values.get('max-pages'), 'max-pages', 10),
      maxDepth: intFlag(parsed.values.get('max-depth'), 'max-depth', 2, 0),
      ...(parsed.values.has('goal') ? { goal: parsed.values.get('goal') } : {}),
      ...(parsed.values.has('strategy') ? { strategy: parsed.values.get('strategy') } : {}),
      ...(parsed.flags.has('external') ? { allowExternalLinks: true } : {}),
      ...(parsed.flags.has('auto-tag') ? { autoTag: true } : {}),
      ...(parsed.lists.has('include') ? { includePatterns: parsed.lists.get('include') } : {}),
      ...(parsed.lists.has('exclude') ? { excludePatterns: parsed.lists.get('exclude') } : {}),
      ...(Object.keys(budget).length > 0 ? { budget } : {}),
    });
    const results = await waitForJob(client, 'crawl', started.id, io);
    if (parsed.json) printJson(io, results);
    else printJobPages(io, results);
    return;
  }
  if (command === 'batch') {
    const parsed = parseArgs(command, args, ['file']);
    let urls = parsed.positionals;
    if (parsed.values.has('file')) {
      if (urls.length > 0) {
        throw new UsageError('Give the batch addresses either as arguments or with --file, not both.');
      }
      const file = parsed.values.get('file') as string;
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch {
        throw new UsageError(`The batch file ${file} could not be read. Check the path and try again.`);
      }
      urls = text.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    }
    if (urls.length === 0) {
      throw new UsageError('The batch command needs at least one URL, or --file with one address per line.');
    }
    const started = await client.request('/api/batch', 'POST', { urls });
    const results = await waitForJob(client, 'batch', started.id, io);
    if (parsed.json) printJson(io, results);
    else printJobPages(io, results);
    return;
  }
  if (command === 'map') {
    const parsed = parseArgs(command, args, ['limit']);
    const url = onePositional(command, parsed);
    const result = await client.request('/api/map', 'POST', {
      url,
      limit: intFlag(parsed.values.get('limit'), 'limit', 1000),
    });
    if (parsed.json) printJson(io, result);
    else for (const found of result.urls ?? []) io.stdout(`${found}\n`);
    return;
  }
  if (command === 'extract') {
    const parsed = parseArgs(
      command,
      args,
      ['schema', 'schema-file', 'fields'],
      ['verify', 'citations', 'embeddings'],
    );
    const url = onePositional(command, parsed);
    const body: Record<string, unknown> = { url, ...(await schemaFromFlags(parsed, true)) };
    if (parsed.flags.has('verify')) body.verifyVisually = true;
    if (parsed.flags.has('citations')) body.format = 'citations';
    if (parsed.flags.has('embeddings')) body.includeEmbeddings = true;
    const result = await client.request('/api/extract', 'POST', body);
    if (parsed.json) printJson(io, result);
    else printJson(io, result.data ?? {});
    return;
  }
  if (command === 'compare') {
    const parsed = parseArgs(command, args, ['schema', 'schema-file']);
    if (parsed.positionals.length < 2) {
      throw new UsageError('The compare command needs at least two URLs.');
    }
    const result = await client.request('/api/compare', 'POST', {
      urls: parsed.positionals,
      ...(await schemaFromFlags(parsed, false)),
    });
    printJson(io, result);
    return;
  }
  if (command === 'infer') {
    const parsed = parseArgs(command, args, []);
    const url = onePositional(command, parsed);
    printJson(io, await client.request('/api/infer-schema', 'POST', { url }));
    return;
  }
  if (command === 'ask') {
    const parsed = parseArgs(command, args, ['crawl-job', 'snapshots']);
    if (parsed.positionals.length === 0) {
      throw new UsageError('The ask command needs a question.');
    }
    const sources = ['crawl-job', 'snapshots'].filter((flag) => parsed.values.has(flag));
    if (sources.length !== 1) {
      throw new UsageError('Give exactly one of --crawl-job or --snapshots.');
    }
    const result = await client.request('/api/ask', 'POST', {
      question: parsed.positionals.join(' '),
      ...(parsed.values.has('crawl-job')
        ? { crawlJobId: parsed.values.get('crawl-job') }
        : {
            snapshotIds: (parsed.values.get('snapshots') as string)
              .split(',')
              .map((part) => part.trim())
              .filter((part) => part !== ''),
          }),
    });
    if (parsed.json) {
      printJson(io, result);
    } else {
      if (result.answer) printMarkdown(io, result.answer);
      for (const passage of result.passages ?? []) {
        io.stdout(`[${passage.index ?? ''}] ${passage.url ?? ''}\n${passage.text ?? ''}\n\n`);
      }
      if (result.note) io.stderr(`${result.note}\n`);
    }
    return;
  }
  if (command === 'entities') {
    const parsed = parseArgs(command, args, ['file']);
    if (!parsed.values.has('file')) {
      throw new UsageError('The entities command needs --file with a JSON list of extraction results.');
    }
    const extractions = await readJsonFile(parsed.values.get('file') as string, 'entities');
    printJson(io, await client.request('/api/entities', 'POST', { extractions }));
    return;
  }
  if (command === 'search') {
    const parsed = parseArgs(command, args, ['limit', 'provider', 'mode'], ['snippet-only']);
    if (parsed.positionals.length === 0) {
      throw new UsageError('The search command needs at least one word to search for.');
    }
    const result = await client.request('/api/search', 'POST', {
      query: parsed.positionals.join(' '),
      limit: intFlag(parsed.values.get('limit'), 'limit', 5),
      ...(parsed.values.has('provider') ? { provider: parsed.values.get('provider') } : {}),
      ...(parsed.values.has('mode') ? { mode: parsed.values.get('mode') } : {}),
      ...(parsed.flags.has('snippet-only') ? { snippetOnly: true } : {}),
    });
    if (parsed.json) {
      printJson(io, result);
    } else if (parsed.flags.has('snippet-only')) {
      for (const hit of result.hits ?? []) {
        io.stdout(`${hit.title ?? ''}\n${hit.url ?? ''}\n${hit.snippet ?? ''}\n\n`);
      }
    } else {
      for (const hit of result.results ?? []) printMarkdown(io, hit.markdown ?? '');
      for (const failure of result.failures ?? []) {
        io.stderr(`Failed: ${failure.url}: ${failure.error}\n`);
      }
    }
    return;
  }
  if (command === 'parse') {
    const parsed = parseArgs(command, args, []);
    const file = onePositional(command, parsed, 'a file');
    let data: Buffer;
    try {
      data = await readFile(file);
    } catch {
      throw new UsageError(`The file ${file} could not be read. Check the path and try again.`);
    }
    const result = await client.requestRaw('/api/parse', data, basename(file));
    if (parsed.json) printJson(io, result);
    else printMarkdown(io, result.markdown ?? '');
    return;
  }
  if (command === 'crawl-script') {
    const parsed = parseArgs(command, args, []);
    const id = onePositional(command, parsed, 'a crawl job ID');
    io.stdout(await client.requestText(`/api/crawl/${encodeURIComponent(id)}/script`));
    return;
  }
  if (command === 'speech') {
    const parsed = parseArgs(command, args, ['out', 'file', 'voice', 'format', 'speed', 'model']);
    const out = parsed.values.get('out');
    if (!out) {
      throw new UsageError('The speech command needs --out <file> for the audio. Audio is binary, so it is written to a file, not printed.');
    }
    let text: string;
    if (parsed.values.has('file')) {
      if (parsed.positionals.length > 0) {
        throw new UsageError('Give the speech text either as words or with --file, not both.');
      }
      const file = parsed.values.get('file') as string;
      try {
        text = await readFile(file, 'utf8');
      } catch {
        throw new UsageError(`The text file ${file} could not be read. Check the path and try again.`);
      }
    } else {
      if (parsed.positionals.length === 0) {
        throw new UsageError('The speech command needs the words to speak, or --file with a text file.');
      }
      text = parsed.positionals.join(' ');
    }
    const speedRaw = parsed.values.get('speed');
    const speed = speedRaw === undefined ? undefined : Number(speedRaw);
    if (speed !== undefined && (!Number.isFinite(speed) || speed < 0.25 || speed > 4)) {
      throw new UsageError('The --speed flag needs a number between 0.25 and 4.');
    }
    const callerKey = io.env.PAGEGLEAN_SPEECH_API_KEY;
    const { bytes, headers } = await client.requestBinary(
      '/api/speech',
      {
        text,
        ...(parsed.values.has('voice') ? { voice: parsed.values.get('voice') } : {}),
        ...(parsed.values.has('format') ? { format: parsed.values.get('format') } : {}),
        ...(parsed.values.has('model') ? { model: parsed.values.get('model') } : {}),
        ...(speed !== undefined ? { speed } : {}),
      },
      callerKey ? { 'x-speech-api-key': callerKey } : {},
    );
    await writeFile(out, bytes);
    const model = headers.get('x-pageglean-speech-model');
    const voice = headers.get('x-pageglean-speech-voice');
    io.stdout(
      `Wrote ${bytes.length} bytes of audio to ${out}${model ? ` (model ${model}` : ''}${voice ? `, voice ${voice})` : model ? ')' : ''}.\n`,
    );
    return;
  }
  if (command === 'jobs') {
    parseArgs(command, args, []);
    printJson(io, await client.request('/api/jobs', 'GET'));
    return;
  }
  if (command === 'snapshots') {
    const parsed = parseArgs(command, args, ['limit']);
    const limit = parsed.values.has('limit')
      ? `?limit=${intFlag(parsed.values.get('limit'), 'limit', 100)}`
      : '';
    printJson(io, await client.request(`/api/snapshots${limit}`, 'GET'));
    return;
  }
  if (command === 'snapshot') {
    const parsed = parseArgs(command, args, [], ['html']);
    const id = onePositional(command, parsed, 'a snapshot ID');
    if (parsed.flags.has('html')) {
      io.stdout(await client.requestText(`/api/snapshots/${encodeURIComponent(id)}/html`));
    } else {
      printJson(io, await client.request(`/api/snapshots/${encodeURIComponent(id)}`, 'GET'));
    }
    return;
  }
  if (command === 'recipes') {
    parseArgs(command, args, []);
    printJson(io, await client.request('/api/recipes', 'GET'));
    return;
  }
  if (command === 'recipe') {
    const parsed = parseArgs(command, args, []);
    const host = onePositional(command, parsed, 'a host');
    printJson(io, await client.request(`/api/recipes/${encodeURIComponent(host)}`, 'GET'));
    return;
  }
  if (command === 'monitors') {
    parseArgs(command, args, []);
    printJson(io, await client.request('/api/monitors', 'GET'));
    return;
  }
  if (command === 'monitor-check') {
    const parsed = parseArgs(command, args, []);
    const id = onePositional(command, parsed, 'a monitor ID');
    printJson(io, await client.request(`/api/monitors/${encodeURIComponent(id)}/check`, 'POST', {}));
    return;
  }
  if (command === 'schedules') {
    parseArgs(command, args, []);
    printJson(io, await client.request('/api/schedules', 'GET'));
    return;
  }
  if (command === 'schedule-run') {
    const parsed = parseArgs(command, args, []);
    const id = onePositional(command, parsed, 'a schedule ID');
    printJson(io, await client.request(`/api/schedules/${encodeURIComponent(id)}/run`, 'POST', {}));
    return;
  }
  if (command === 'export-quarry') {
    const parsed = parseArgs(command, args, ['job', 'snapshots']);
    const given = ['job', 'snapshots'].filter((flag) => parsed.values.has(flag));
    if (given.length !== 1) {
      throw new UsageError('Give exactly one of --job or --snapshots.');
    }
    const result = await client.request('/api/export/quarry', 'POST', {
      ...(parsed.values.has('job')
        ? { jobId: parsed.values.get('job') }
        : {
            snapshotIds: (parsed.values.get('snapshots') as string)
              .split(',')
              .map((part) => part.trim())
              .filter((part) => part !== ''),
          }),
    });
    if (parsed.json) printJson(io, result);
    else io.stdout(result.jsonl ?? '');
    return;
  }
  if (command === 'health') {
    parseArgs(command, args, []);
    printJson(io, await client.request('/health', 'GET'));
    return;
  }
  if (command === 'config') {
    parseArgs(command, args, []);
    printJson(io, await client.request('/api/config/summary', 'GET'));
    return;
  }
  if (command === 'metrics') {
    parseArgs(command, args, []);
    io.stdout(await client.requestText('/metrics'));
    return;
  }
  if (command === 'usage') {
    const parsed = parseArgs(command, args, ['price-per-1k']);
    const file = onePositional(command, parsed, 'a result file');
    const input = await readJsonFile(file, 'result');
    let price: number | undefined;
    if (parsed.values.has('price-per-1k')) {
      price = Number(parsed.values.get('price-per-1k'));
      if (!Number.isFinite(price) || price < 0) {
        throw new UsageError('The --price-per-1k flag needs a number of 0 or more.');
      }
    }
    printJson(io, summarizeUsage(input, price));
    return;
  }
  throw new UsageError(`Unknown command "${command}".`);
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  try {
    // The global --server flag is accepted anywhere on the line.
    let server: string | undefined;
    const rest: string[] = [];
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index] as string;
      if (arg === '--server') {
        const next = argv[index + 1];
        if (next === undefined) throw new UsageError('The --server flag needs a value.');
        server = next;
        index += 1;
      } else if (arg.startsWith('--server=')) {
        server = arg.slice('--server='.length);
      } else {
        rest.push(arg);
      }
    }
    if (rest.length === 0) {
      io.stderr(GENERAL_USAGE);
      return 2;
    }
    const [command, ...args] = rest as [string, ...string[]];
    if (command === '--help' || command === '-h' || command === 'help') {
      io.stdout(GENERAL_USAGE);
      return 0;
    }
    if (args.includes('--help') || args.includes('-h')) {
      if (command in COMMAND_USAGE) {
        io.stdout(`${COMMAND_USAGE[command]}\n`);
        return 0;
      }
      throw new UsageError(`Unknown command "${command}".`);
    }
    if (command === 'serve') {
      if (args.length > 0) throw new UsageError('The serve command takes no arguments.');
      await import('./index.js');
      return 0;
    }
    if (!(command in COMMAND_USAGE)) {
      throw new UsageError(`Unknown command "${command}".`);
    }
    const baseUrl = (server || io.env.PAGEGLEAN_URL || 'http://localhost:3000').replace(/\/+$/, '');
    const client = makeClient(baseUrl, io.env.PAGEGLEAN_API_KEY, io.fetchFn ?? fetch);
    await runCommand(command, args, client, io);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`${error.message}\n\n${GENERAL_USAGE}`);
      return 2;
    }
    if (error instanceof RequestError) {
      io.stderr(`${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

// Runs the command line when this file is the process entry point,
// and does nothing when it is imported (the tests import runCli).
const entryPoint = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (entryPoint === import.meta.url) {
  const code = await runCli(process.argv.slice(2), {
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
    env: process.env,
  });
  process.exitCode = code;
}
