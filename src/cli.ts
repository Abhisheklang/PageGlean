import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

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
  pageglean scrape <url> [--transcribe-media] [--json]
  pageglean crawl <url> [--max-pages <n>] [--max-depth <n>] [--json]
  pageglean map <url> [--limit <n>] [--json]
  pageglean extract <url> (--schema <json> | --schema-file <file> | --fields <list>) [--json]
  pageglean search <words...> [--limit <n>] [--json]
  pageglean serve

The commands talk to a PageGlean server. The server address comes from
--server, then the PAGEGLEAN_URL environment variable, then
http://localhost:3000. When the server requires an API key, set
PAGEGLEAN_API_KEY in the environment.

serve starts the server in this process, configured by the same
environment variables as npm start.
`;

const COMMAND_USAGE: Record<string, string> = {
  scrape: 'Usage: pageglean scrape <url> [--transcribe-media] [--json]\n\nPrints the page as clean markdown. With --transcribe-media, the audio and video files the page embeds are transcribed and their transcripts appended, when the server has a transcription provider configured. With --json, prints the whole scrape result.',
  crawl:
    'Usage: pageglean crawl <url> [--max-pages <n>] [--max-depth <n>] [--json]\n\nStarts a crawl, waits for it to finish, and prints each page\'s markdown. With --json, prints the whole results object.',
  map: 'Usage: pageglean map <url> [--limit <n>] [--json]\n\nPrints the site\'s URLs, one per line. With --json, prints the whole map result.',
  extract:
    'Usage: pageglean extract <url> (--schema <json> | --schema-file <file> | --fields <list>) [--json]\n\nPrints the extracted data as JSON. --fields takes plain-language field descriptions separated by commas, for example "the price, the rating". With --json, prints the whole extraction result.',
  search:
    'Usage: pageglean search <words...> [--limit <n>] [--json]\n\nSearches and prints the full markdown of each result. With --json, prints the whole search result.',
  serve: 'Usage: pageglean serve\n\nStarts the PageGlean server in this process.',
};

interface ParsedArgs {
  positionals: string[];
  values: Map<string, string>;
  flags: Set<string>;
  json: boolean;
}

function parseArgs(
  command: string,
  args: string[],
  valueFlags: string[],
  boolFlags: string[] = [],
): ParsedArgs {
  const positionals: string[] = [];
  const values = new Map<string, string>();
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
      if (!valueFlags.includes(name)) {
        throw new UsageError(`Unknown flag --${name} for the ${command} command.`);
      }
      if (equals !== -1) {
        values.set(name, arg.slice(equals + 1));
      } else {
        const next = args[index + 1];
        if (next === undefined || next.startsWith('--')) {
          throw new UsageError(`The --${name} flag needs a value.`);
        }
        values.set(name, next);
        index += 1;
      }
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      throw new UsageError(`Unknown flag ${arg} for the ${command} command.`);
    }
    positionals.push(arg);
  }
  return { positionals, values, flags, json };
}

function intFlag(raw: string | undefined, flag: string, fallback: number, min = 1): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min) {
    throw new UsageError(`The --${flag} flag needs a whole number of at least ${min}. Got "${raw}".`);
  }
  return value;
}

function onePositional(command: string, parsed: ParsedArgs): string {
  if (parsed.positionals.length === 0) {
    throw new UsageError(`The ${command} command needs a URL.`);
  }
  if (parsed.positionals.length > 1) {
    throw new UsageError(`The ${command} command takes one URL. Got ${parsed.positionals.length}.`);
  }
  return parsed.positionals[0] as string;
}

interface Client {
  request: (path: string, method: 'GET' | 'POST', body?: unknown) => Promise<any>;
}

function makeClient(baseUrl: string, apiKey: string | undefined, fetchFn: typeof fetch): Client {
  const request = async (path: string, method: 'GET' | 'POST', body?: unknown): Promise<any> => {
    let response: Response;
    try {
      response = await fetchFn(`${baseUrl}${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new RequestError(
        `The PageGlean server at ${baseUrl} could not be reached. Start the server first, or point PAGEGLEAN_URL at the address it is running on.`,
      );
    }
    const text = await response.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const message =
        data && data.error && typeof data.error.message === 'string'
          ? data.error.message
          : `The server answered with status ${response.status}.`;
      throw new RequestError(message);
    }
    return data;
  };
  return { request };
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

async function runCommand(command: string, args: string[], client: Client, io: CliIo): Promise<void> {
  if (command === 'scrape') {
    const parsed = parseArgs(command, args, [], ['transcribe-media']);
    const url = onePositional(command, parsed);
    const result = await client.request('/api/scrape', 'POST', {
      url,
      ...(parsed.flags.has('transcribe-media') ? { transcribeMedia: true } : {}),
    });
    if (parsed.json) printJson(io, result);
    else printMarkdown(io, result.markdown ?? '');
    return;
  }
  if (command === 'crawl') {
    const parsed = parseArgs(command, args, ['max-pages', 'max-depth']);
    const url = onePositional(command, parsed);
    const started = await client.request('/api/crawl', 'POST', {
      url,
      maxPages: intFlag(parsed.values.get('max-pages'), 'max-pages', 10),
      maxDepth: intFlag(parsed.values.get('max-depth'), 'max-depth', 2, 0),
    });
    const results = await waitForJob(client, 'crawl', started.id, io);
    if (parsed.json) {
      printJson(io, results);
    } else {
      for (const page of results.pages ?? []) printMarkdown(io, page.markdown ?? '');
      for (const failure of results.failures ?? []) {
        io.stderr(`Failed: ${failure.url}: ${failure.error}\n`);
      }
    }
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
    const parsed = parseArgs(command, args, ['schema', 'schema-file', 'fields']);
    const url = onePositional(command, parsed);
    const given = ['schema', 'schema-file', 'fields'].filter((flag) => parsed.values.has(flag));
    if (given.length !== 1) {
      throw new UsageError('Give exactly one of --schema, --schema-file or --fields.');
    }
    let body: Record<string, unknown> = { url };
    if (parsed.values.has('schema')) {
      let schema: unknown;
      try {
        schema = JSON.parse(parsed.values.get('schema') as string);
      } catch {
        throw new UsageError('The --schema value is not valid JSON. Check the brackets and commas.');
      }
      body = { ...body, schema };
    } else if (parsed.values.has('schema-file')) {
      const file = parsed.values.get('schema-file') as string;
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch {
        throw new UsageError(`The schema file ${file} could not be read. Check the path and try again.`);
      }
      try {
        body = { ...body, schema: JSON.parse(text) };
      } catch {
        throw new UsageError(`The schema file ${file} does not hold valid JSON. Check the brackets and commas.`);
      }
    } else {
      const fields = (parsed.values.get('fields') as string)
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part !== '');
      if (fields.length === 0) {
        throw new UsageError('The --fields value names no fields. Separate the descriptions with commas.');
      }
      body = { ...body, fields };
    }
    const result = await client.request('/api/extract', 'POST', body);
    if (parsed.json) printJson(io, result);
    else printJson(io, result.data ?? {});
    return;
  }
  if (command === 'search') {
    const parsed = parseArgs(command, args, ['limit']);
    if (parsed.positionals.length === 0) {
      throw new UsageError('The search command needs at least one word to search for.');
    }
    const result = await client.request('/api/search', 'POST', {
      query: parsed.positionals.join(' '),
      limit: intFlag(parsed.values.get('limit'), 'limit', 5),
    });
    if (parsed.json) {
      printJson(io, result);
    } else {
      for (const hit of result.results ?? []) printMarkdown(io, hit.markdown ?? '');
      for (const failure of result.failures ?? []) {
        io.stderr(`Failed: ${failure.url}: ${failure.error}\n`);
      }
    }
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
