import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli, type CliIo } from '../src/cli.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, testConfig, type RunningApp } from './helpers.js';

// The command line, driven in process against an app backed by the
// fixture server, plus one spawned-process run for the help text and
// the entry point. The CLI is a client: every test here goes through
// the real HTTP API of the app it points at.

const execFileAsync = promisify(execFile);

let fixtures: FixtureServer;
let app: RunningApp;
let dataDir: string;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  dataDir = mkdtempSync(path.join(tmpdir(), 'pageglean-cli-'));
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir,
      searchBaseUrl: `${fixtures.baseUrl}/bing-search`,
    }),
  );
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

function capture(extraEnv: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    env: { PAGEGLEAN_URL: app.baseUrl, ...extraEnv },
    pollDelayMs: 10,
    pollTimeoutMs: 30_000,
  };
  return { io, out: () => out.join(''), err: () => err.join('') };
}

describe('the pageglean command line', () => {
  it('prints a scrape as markdown, and as JSON with --json', async () => {
    const plain = capture();
    expect(await runCli(['scrape', `${fixtures.baseUrl}/article`], plain.io)).toBe(0);
    expect(plain.out()).toContain('Gardens of the North');
    expect(plain.err()).toBe('');

    const asJson = capture();
    expect(await runCli(['scrape', `${fixtures.baseUrl}/article`, '--json'], asJson.io)).toBe(0);
    const parsed = JSON.parse(asJson.out());
    expect(parsed.title).toContain('Gardens of the North');
    expect(parsed.markdown).toContain('northern garden');
  });

  it('crawls and prints the pages', async () => {
    const run = capture();
    const code = await runCli(
      ['crawl', `${fixtures.baseUrl}/site/`, '--max-pages', '1', '--max-depth', '0'],
      run.io,
    );
    expect(code).toBe(0);
    expect(run.out()).toContain('Fixture Site Home');

    const asJson = capture();
    expect(
      await runCli(
        ['crawl', `${fixtures.baseUrl}/site/`, '--max-pages', '1', '--json'],
        asJson.io,
      ),
    ).toBe(0);
    expect(JSON.parse(asJson.out()).pages).toHaveLength(1);
  });

  it('maps a site to one URL per line', async () => {
    const run = capture();
    expect(await runCli(['map', `${fixtures.baseUrl}/site/`, '--limit', '3'], run.io)).toBe(0);
    const lines = run.out().trim().split('\n');
    expect(lines.length).toBe(3);
    expect(lines[0]).toBe(`${fixtures.baseUrl}/site/`);
  });

  it('extracts with a schema, a schema file and plain-language fields', async () => {
    const schema = JSON.stringify({
      type: 'object',
      fields: {
        name: { type: 'string' },
        offers: { type: 'object', fields: { price: { type: 'number' } } },
      },
    });
    const bySchema = capture();
    expect(
      await runCli(['extract', `${fixtures.baseUrl}/product`, '--schema', schema], bySchema.io),
    ).toBe(0);
    const data = JSON.parse(bySchema.out());
    expect(data.name).toBe('Trail Boots');
    expect(data.offers.price).toBe(129.95);

    const schemaFile = path.join(dataDir, 'schema.json');
    writeFileSync(schemaFile, schema, 'utf8');
    const byFile = capture();
    expect(
      await runCli(['extract', `${fixtures.baseUrl}/product`, '--schema-file', schemaFile], byFile.io),
    ).toBe(0);
    expect(JSON.parse(byFile.out()).name).toBe('Trail Boots');

    const byFields = capture();
    expect(
      await runCli(
        ['extract', `${fixtures.baseUrl}/product`, '--fields', 'the price, the rating'],
        byFields.io,
      ),
    ).toBe(0);
    const fieldData = JSON.parse(byFields.out());
    expect(fieldData.price).toBe(129.95);
    expect(fieldData.rating).toBe(4.5);
  });

  it('searches and prints the full content of the hits', async () => {
    const run = capture();
    expect(await runCli(['search', 'fixture', 'gardens'], run.io)).toBe(0);
    expect(run.out()).toContain('Gardens of the North');
    expect(run.out()).toContain('Planets Compared');

    const asJson = capture();
    expect(await runCli(['search', 'fixture', 'gardens', '--limit', '1', '--json'], asJson.io)).toBe(0);
    expect(JSON.parse(asJson.out()).results).toHaveLength(1);
  });

  it('fails plainly for unknown commands, unknown flags and missing arguments', async () => {
    const unknown = capture();
    expect(await runCli(['frobnicate'], unknown.io)).toBe(2);
    expect(unknown.err()).toContain('Unknown command "frobnicate"');

    const badFlag = capture();
    expect(await runCli(['scrape', `${fixtures.baseUrl}/article`, '--bogus'], badFlag.io)).toBe(2);
    expect(badFlag.err()).toContain('Unknown flag --bogus');

    const missing = capture();
    expect(await runCli(['scrape'], missing.io)).toBe(2);
    expect(missing.err()).toContain('needs a URL');

    const badSchema = capture();
    expect(
      await runCli(['extract', `${fixtures.baseUrl}/product`, '--schema', '{not json'], badSchema.io),
    ).toBe(2);
    expect(badSchema.err()).toContain('not valid JSON');
  });

  it('reports a server refusal with exit code 1', async () => {
    const run = capture();
    expect(await runCli(['scrape', 'not a url'], run.io)).toBe(1);
    expect(run.err()).toContain('does not parse as a URL');
    expect(run.out()).toBe('');
  });

  it('prints plain help', async () => {
    const run = capture();
    expect(await runCli(['--help'], run.io)).toBe(0);
    expect(run.out()).toContain('PageGlean command line');
    expect(run.out()).toContain('pageglean scrape <url>');

    const commandHelp = capture();
    expect(await runCli(['extract', '--help'], commandHelp.io)).toBe(0);
    expect(commandHelp.out()).toContain('--schema-file');
  });

  it(
    'runs as a process entry point',
    async () => {
      const repo = path.resolve(__dirname, '..');
      const { stdout } = await execFileAsync(
        process.execPath,
        ['--import', 'tsx', 'src/cli.ts', '--help'],
        { cwd: repo, timeout: 60_000 },
      );
      expect(stdout).toContain('PageGlean command line');
      expect(stdout).toContain('PAGEGLEAN_URL');
    },
    90_000,
  );
});
