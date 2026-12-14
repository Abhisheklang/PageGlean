import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';

// The MCP server: a separate stdio process. The test speaks the
// protocol to it directly: initialize, tools/list, and one real
// scrape of the fixture site through tools/call.

let fixtures: FixtureServer;
let child: ChildProcessWithoutNullStreams;
let nextId = 1;
const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
let buffer = '';

function rpc(method: string, params?: Record<string, unknown>): Promise<any> {
  const id = nextId;
  nextId += 1;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

function notify(method: string): void {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
}

beforeAll(async () => {
  fixtures = await startFixtureServer();
  const dataDir = mkdtempSync(path.join(tmpdir(), 'pageglean-mcp-'));
  child = spawn(
    process.execPath,
    ['--import', 'tsx', 'src/mcp.ts'],
    {
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...process.env,
        PAGEGLEAN_ALLOW_PRIVATE: '1',
        PAGEGLEAN_DATA_DIR: dataDir,
        PAGEGLEAN_SNAPSHOTS: '0',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline === -1) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line === '') continue;
      const message = JSON.parse(line);
      if (message.id !== undefined && pending.has(message.id)) {
        const entry = pending.get(message.id) as { resolve: (value: any) => void };
        pending.delete(message.id);
        entry.resolve(message);
      }
    }
  });
  await rpc('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'pageglean-test', version: '0' },
  });
  notify('notifications/initialized');
}, 60_000);

afterAll(async () => {
  child.stdin.end();
  child.kill();
  await fixtures.close();
});

describe('the MCP server', () => {
  it('answers initialize with its name and version', async () => {
    const response = await rpc('initialize', { protocolVersion: '2025-03-26' });
    expect(response.result.serverInfo.name).toBe('pageglean');
    expect(response.result.protocolVersion).toBe('2025-03-26');
  });

  it('lists the tools', async () => {
    const response = await rpc('tools/list');
    const names = response.result.tools.map((tool: any) => tool.name).sort();
    expect(names).toEqual([
      'batch_start', 'batch_status', 'compare', 'crawl_script', 'crawl_start', 'crawl_status',
      'entities', 'extract', 'infer_schema', 'jobs_list', 'map', 'monitors_list',
      'parse', 'presets', 'recipes_list', 'schedules_list', 'scrape', 'search',
      'snapshots_list', 'speech', 'usage_summary',
    ]);
    for (const tool of response.result.tools) {
      expect(tool.inputSchema.type).toBe('object');
      expect(typeof tool.description).toBe('string');
    }
  });

  it('scrapes the fixture site through tools/call', async () => {
    const response = await rpc('tools/call', {
      name: 'scrape',
      arguments: { url: `${fixtures.baseUrl}/article` },
    });
    expect(response.result.isError).toBe(false);
    const payload = JSON.parse(response.result.content[0].text);
    expect(payload.url).toContain('/article');
    expect(payload.markdown).toContain('Gardens of the North');
    expect(payload.markdown).toContain('Every keeper keeps a notebook');
  }, 30_000);

  it('extracts with the shared schema format', async () => {
    const response = await rpc('tools/call', {
      name: 'extract',
      arguments: {
        url: `${fixtures.baseUrl}/product`,
        schema: { type: 'object', fields: { price: { type: 'number' } } },
      },
    });
    expect(response.result.isError).toBe(false);
    const payload = JSON.parse(response.result.content[0].text);
    expect(payload.data.price).toBe(129.95);
    expect(payload.fieldSources.price).toBe('json-ld');
  }, 30_000);

  it('starts a crawl and reads its status back', async () => {
    const started = await rpc('tools/call', {
      name: 'crawl_start',
      arguments: { url: `${fixtures.baseUrl}/site/`, maxPages: 3, maxDepth: 1 },
    });
    expect(started.result.isError).toBe(false);
    const { jobId } = JSON.parse(started.result.content[0].text);
    expect(typeof jobId).toBe('string');
    const deadline = Date.now() + 30_000;
    for (;;) {
      const status = await rpc('tools/call', { name: 'crawl_status', arguments: { jobId } });
      const payload = JSON.parse(status.result.content[0].text);
      if (payload.status === 'done') {
        expect(payload.progress.succeeded).toBeGreaterThanOrEqual(2);
        expect(Array.isArray(payload.pages)).toBe(true);
        break;
      }
      if (Date.now() > deadline) throw new Error('crawl did not finish');
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }, 60_000);

  it('reports a tool error as an error result, not a crash', async () => {
    const response = await rpc('tools/call', {
      name: 'scrape',
      arguments: { url: 'http://127.0.0.1:9/nope' },
    });
    // The address is allowed in this test config, so the failure is
    // the refused connection; either way the protocol answer is an
    // isError result and the server stays alive for the next call.
    expect(response.result.isError).toBe(true);
    const after = await rpc('tools/list');
    expect(after.result.tools).toHaveLength(21);
  }, 30_000);

  it('answers an unknown method with a JSON-RPC error', async () => {
    const response = await rpc('no/such-method');
    expect(response.error.code).toBe(-32601);
  });
});
