import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testConfig } from './helpers.js';
import { decodeBody } from '../src/net/decode.js';
import { ScrapeService } from '../src/scrape/service.js';
import { applyPreset } from '../src/scrape/options.js';
import { groupEntities } from '../src/llm/entities.js';
import { operatorKeyFor } from '../src/search/providers.js';
import { rendererGraceMs, DEFAULT_RENDERER_GRACE_MS } from '../src/render/browserEngine.js';
import { detectFormat, parseFile } from '../src/parse/parseFile.js';

// Regression tests for the deep-test fixes: charset decoding,
// binary and empty responses, JSON served as HTML, enum guards at
// the source, and the MCP protocol and argument validation.

describe('charset decoding', () => {
  it('decodes windows-1252 bytes from the header charset', () => {
    // 0x93 and 0x94 are curly quotes in windows-1252, controls in latin1.
    const bytes = Buffer.concat([
      Buffer.from('<p>', 'latin1'),
      Buffer.from([0x93]),
      Buffer.from('Caf', 'latin1'),
      Buffer.from([0xe9, 0x94]),
      Buffer.from('</p>', 'latin1'),
    ]);
    expect(decodeBody(bytes, 'text/html; charset=windows-1252')).toContain('\u201cCaf\u00e9\u201d');
    expect(decodeBody(bytes, 'text/html; charset=iso-8859-1')).toContain('Caf\u00e9');
    expect(decodeBody(bytes, 'text/html; charset=latin1')).toContain('Caf\u00e9');
  });

  it('decodes shift_jis from the header charset', () => {
    const bytes = Buffer.from([0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd]);
    expect(decodeBody(bytes, 'text/html; charset=shift_jis')).toBe('\u3053\u3093\u306b\u3061\u306f');
  });

  it('reads a meta charset when the header has none', () => {
    const bytes = Buffer.concat([
      Buffer.from('<html><head><meta charset="iso-8859-1"><title>Caf', 'latin1'),
      Buffer.from([0xe9]),
      Buffer.from('</title></head></html>', 'latin1'),
    ]);
    expect(decodeBody(bytes, 'text/html')).toContain('Caf\u00e9');
  });

  it('reads an http-equiv meta charset', () => {
    const bytes = Buffer.concat([
      Buffer.from(
        '<html><head><meta http-equiv="Content-Type" content="text/html; charset=windows-1252"></head><body>caf',
        'latin1',
      ),
      Buffer.from([0xe9]),
      Buffer.from('</body></html>', 'latin1'),
    ]);
    expect(decodeBody(bytes, 'text/html')).toContain('caf\u00e9');
  });

  it('falls back to UTF-8 for an unknown label and honours a BOM', () => {
    expect(decodeBody(Buffer.from('caf\u00e9', 'utf8'), 'text/html; charset=x-bogus-9')).toBe('caf\u00e9');
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hi', 'utf16le')]);
    expect(decodeBody(utf16, 'text/html; charset=utf-8')).toBe('Hi');
  });
});

describe('source-level enum and shape guards', () => {
  it('refuses an unknown scrape preset by name', () => {
    expect(() => applyPreset({ preset: 'bogus-preset' as never })).toThrow(/not one of the four presets/);
  });

  it('refuses an unknown search provider by name', () => {
    expect(() => operatorKeyFor('google' as never, {})).toThrow(/not a search provider/);
  });

  it('refuses malformed entity inputs instead of crashing or shredding strings', () => {
    expect(() => groupEntities([null] as never)).toThrow(/must be an object with a data map/);
    expect(() => groupEntities(['North Peak'] as never)).toThrow(/must be an object with a data map/);
    expect(() => groupEntities([{ url: 'https://example.com/' }] as never)).toThrow(/\.data must be an object map/);
    expect(() => groupEntities([{ data: 'North Peak' }] as never)).toThrow(/\.data must be an object map/);
    expect(groupEntities([{ data: { name: 'North Peak' } }]).fields.name?.[0]?.canonical).toBe('North Peak');
  });

  it('validates the renderer grace setting', () => {
    expect(rendererGraceMs({})).toBe(DEFAULT_RENDERER_GRACE_MS);
    expect(rendererGraceMs({ PAGEGLEAN_RENDERER_GRACE_MS: '2500' })).toBe(2500);
    expect(rendererGraceMs({ PAGEGLEAN_RENDERER_GRACE_MS: 'soon' })).toBe(DEFAULT_RENDERER_GRACE_MS);
    expect(rendererGraceMs({ PAGEGLEAN_RENDERER_GRACE_MS: '-5' })).toBe(DEFAULT_RENDERER_GRACE_MS);
  });

  it('ships a CLI shebang and a private root package', () => {
    const root = path.resolve(__dirname, '..');
    expect(readFileSync(path.join(root, 'src/cli.ts'), 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true);
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.private).toBe(true);
  });

  it('sniffs JSON served as text/html', async () => {
    const data = Buffer.from(JSON.stringify({ title: 'Widget', price: 42 }), 'utf8');
    expect(detectFormat(data, { contentType: 'text/html' }, 'page')).toBe('json');
    const outcome = await parseFile(data, { contentType: 'text/html', filename: 'page' });
    expect(outcome.format).toBe('json');
    expect(outcome.markdown).toContain('Widget');
  });
});

describe('scrape of non-UTF-8, binary, empty and JSON-as-HTML responses', () => {
  let server: Server;
  let base: string;
  let service: ScrapeService;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const latin1Page = Buffer.concat([
        Buffer.from('<html><head><title>Caf', 'latin1'),
        Buffer.from([0xe9]),
        Buffer.from(' Page</title></head><body><main><h1>Caf', 'latin1'),
        Buffer.from([0xe9]),
        Buffer.from(' r', 'latin1'),
        Buffer.from([0xe9]),
        Buffer.from('sum', 'latin1'),
        Buffer.from([0xe9]),
        Buffer.from(' with enough words to read as a page of text for the cleaner.</h1></main></body></html>', 'latin1'),
      ]);
      switch (request.url) {
        case '/latin1':
          response.writeHead(200, { 'content-type': 'text/html; charset=iso-8859-1' });
          response.end(latin1Page);
          return;
        case '/meta': {
          const withMeta = Buffer.concat([
            Buffer.from('<html><head><meta charset="iso-8859-1"><title>Meta Caf', 'latin1'),
            Buffer.from([0xe9]),
            Buffer.from('</title></head><body><main><p>Meta caf', 'latin1'),
            Buffer.from([0xe9]),
            Buffer.from(' text with enough words to read as a page of text here.</p></main></body></html>', 'latin1'),
          ]);
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end(withMeta);
          return;
        }
        case '/binary': {
          const bytes = Buffer.alloc(4096);
          for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 256;
          response.writeHead(200, { 'content-type': 'application/octet-stream' });
          response.end(bytes);
          return;
        }
        case '/empty':
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end('');
          return;
        case '/no-content':
          response.writeHead(204);
          response.end();
          return;
        case '/empty-shell':
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end('<html><head><title>Shell</title></head><body></body></html>');
          return;
        case '/json-as-html':
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end(JSON.stringify({ title: 'Widget Pro', price: 42.5 }));
          return;
        default:
          response.writeHead(404, { 'content-type': 'text/html' });
          response.end('<html><body>Not here.</body></html>');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${address.port}`;
    service = new ScrapeService(
      testConfig({ allowPrivateAddresses: true, minTextChars: 0, snapshotsEnabled: false }),
    );
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('decodes a latin1 page from the header charset', async () => {
    const result = await service.scrape(`${base}/latin1`);
    expect(result.title).toContain('Caf\u00e9');
    expect(result.markdown).toContain('r\u00e9sum\u00e9');
    expect(result.markdown).not.toContain('\uFFFD');
  });

  it('decodes a latin1 page from the meta charset', async () => {
    const result = await service.scrape(`${base}/meta`);
    expect(result.title).toContain('Meta Caf\u00e9');
    expect(result.markdown).not.toContain('\uFFFD');
  });

  it('refuses a binary response instead of returning garbage markdown', async () => {
    await expect(service.scrape(`${base}/binary`)).rejects.toMatchObject({
      code: 'UNSUPPORTED_FILE',
      httpStatus: 415,
    });
  });

  it('warns on an empty body, a 204 and an empty shell', async () => {
    const empty = await service.scrape(`${base}/empty`);
    expect(empty.markdown.trim()).toBe('');
    expect(empty.warnings.join(' ')).toMatch(/empty body/);
    const noContent = await service.scrape(`${base}/no-content`);
    expect(noContent.status).toBe(204);
    expect(noContent.warnings.join(' ')).toMatch(/204 No Content/);
    const shell = await service.scrape(`${base}/empty-shell`);
    expect(shell.warnings.join(' ')).toMatch(/no readable text/);
  });

  it('reads JSON served as text/html through the file pipeline', async () => {
    const result = await service.scrape(`${base}/json-as-html`);
    expect(result.file?.format).toBe('json');
    expect(result.markdown).toContain('Widget Pro');
  });
});

describe('MCP protocol and argument validation', () => {
  let child: ChildProcessWithoutNullStreams;
  const waiters: Array<(message: any) => void> = [];
  let buffer = '';
  let nextId = 1;

  function sendRaw(line: string): Promise<any> {
    return new Promise((resolve) => {
      waiters.push(resolve);
      child.stdin.write(`${line}\n`);
    });
  }

  function rpc(method: string, params?: unknown): Promise<any> {
    const id = nextId;
    nextId += 1;
    return sendRaw(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  }

  async function callTool(name: string, args: unknown): Promise<any> {
    const response = await rpc('tools/call', { name, arguments: args });
    return response;
  }

  function toolText(response: any): string {
    return response.result?.content?.[0]?.text ?? '';
  }

  beforeAll(async () => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith('PAGEGLEAN_')) env[key] = value;
    }
    child = spawn(process.execPath, ['--import', 'tsx', 'src/mcp.ts'], {
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...env,
        PAGEGLEAN_ALLOW_PRIVATE: '1',
        PAGEGLEAN_DATA_DIR: mkdtempSync(path.join(tmpdir(), 'pageglean-mcp-validation-')),
        PAGEGLEAN_SNAPSHOTS: '0',
        PAGEGLEAN_HOST_MIN_INTERVAL_MS: '0',
        PAGEGLEAN_MIN_TEXT_CHARS: '0',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline === -1) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line === '') continue;
        const resolve = waiters.shift();
        if (resolve) resolve(JSON.parse(line));
      }
    });
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    expect(init.result.protocolVersion).toBe('2025-03-26');
  }, 60_000);

  afterAll(() => {
    child.stdin.end();
    child.kill();
  });

  it('answers invalid request lines with -32600 and stays alive', async () => {
    for (const line of ['null', '42', '"hello"', '[{"jsonrpc":"2.0","id":1,"method":"ping"}]']) {
      const response = await sendRaw(line);
      expect(response.error.code).toBe(-32600);
      expect(response.id).toBeNull();
    }
    const ping = await rpc('ping');
    expect(ping.result).toEqual({});
  });

  it('refuses bad jsonrpc, method, id and params shapes', async () => {
    expect((await sendRaw(JSON.stringify({ id: 90, method: 'ping' }))).error.code).toBe(-32600);
    expect(
      (await sendRaw(JSON.stringify({ jsonrpc: '1.0', id: 91, method: 'ping' }))).error.code,
    ).toBe(-32600);
    expect(
      (await sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 92, method: 7 }))).error.code,
    ).toBe(-32600);
    const nullId = await sendRaw(JSON.stringify({ jsonrpc: '2.0', id: null, method: 'ping' }));
    expect(nullId.error.code).toBe(-32600);
    expect((await rpc('tools/list', [])).error.code).toBe(-32602);
    expect((await rpc('tools/call', { name: 'presets', arguments: [] })).error.code).toBe(-32602);
    expect((await rpc('tools/call', { name: 'presets', arguments: 'x' })).error.code).toBe(-32602);
    expect((await rpc('tools/call', { name: 'presets', arguments: null })).error.code).toBe(-32602);
  });

  it('negotiates the protocol version instead of echoing garbage', async () => {
    const garbage = await rpc('initialize', { protocolVersion: '1999-01-01-garbage' });
    expect(garbage.result.protocolVersion).toBe('2025-03-26');
    const older = await rpc('initialize', { protocolVersion: '2024-11-05' });
    expect(older.result.protocolVersion).toBe('2024-11-05');
  });

  it('rejects unknown arguments on every shape of tool', async () => {
    const cases: Array<[string, unknown]> = [
      ['scrape', { url: 'https://example.com/', bogusArg: 1 }],
      ['extract', { url: 'https://example.com/', schema: { type: 'object', fields: {} }, mode: 'llm-filled' }],
      ['crawl_start', { url: 'https://example.com/', webhookUrl: 'https://example.com/hook' }],
      ['recipes_list', { host: 'example.com' }],
      ['monitors_list', { limit: 5 }],
      ['jobs_list', { status: 'done' }],
      ['presets', { name: 'reader' }],
    ];
    for (const [name, args] of cases) {
      const response = await callTool(name, args);
      expect(response.result.isError, name).toBe(true);
      expect(toolText(response), name).toMatch(/Unknown argument/);
    }
  });

  it('rejects invalid enum values with the allowed list', async () => {
    const cases: Array<[string, unknown, RegExp]> = [
      ['scrape', { url: 'https://example.com/', preset: 'bogus-preset' }, /reader, index, research, agent/],
      ['search', { query: 'x', provider: 'google' }, /auto, bing, brave, tavily, exa/],
      ['search', { query: 'x', mode: 'videos' }, /web, news, images/],
      ['search', { query: 'x', freshness: 'hour' }, /day, week, month, year/],
      ['speech', { text: 'hi', format: 'ogg' }, /mp3, opus, aac, flac, wav, pcm/],
    ];
    for (const [name, args, pattern] of cases) {
      const response = await callTool(name, args);
      expect(response.result.isError, name).toBe(true);
      expect(toolText(response), name).toMatch(pattern);
      expect(toolText(response), name).not.toMatch(/failed inside PageGlean/);
    }
  });

  it('enforces numeric bounds and whole numbers from the schema', async () => {
    const cases: Array<[string, unknown]> = [
      ['crawl_start', { url: 'https://example.com/', maxDepth: -1 }],
      ['crawl_start', { url: 'https://example.com/', maxDepth: 99 }],
      ['crawl_start', { url: 'https://example.com/', maxDepth: 1.5 }],
      ['map', { url: 'https://example.com/', limit: 0 }],
      ['map', { url: 'https://example.com/', limit: -5 }],
      ['map', { url: 'https://example.com/', limit: 999999 }],
      ['map', { url: 'https://example.com/', limit: 2.5 }],
      ['search', { query: 'x', limit: 0 }],
      ['search', { query: 'x', limit: 500 }],
      ['search', { query: 'x', limit: 2.5 }],
      ['snapshots_list', { limit: 0 }],
      ['snapshots_list', { limit: 99999 }],
      ['speech', { text: 'hi', speed: 100 }],
      ['usage_summary', { results: [], pricePerThousandTokens: -5 }],
    ];
    for (const [name, args] of cases) {
      const response = await callTool(name, args);
      expect(response.result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(toolText(response)).toMatch(/whole number|must be from/);
    }
  });

  it('rejects wrong-shape optional arguments instead of ignoring them', async () => {
    const cases: Array<[string, unknown]> = [
      ['scrape', { url: 'https://example.com/', targetSelectors: 'main' }],
      ['scrape', { url: 'https://example.com/', output: 'markdown' }],
      ['crawl_start', { url: 'https://example.com/', includePatterns: '/a' }],
      ['scrape', { url: 'https://example.com/', includeHtml: 'yes' }],
    ];
    for (const [name, args] of cases) {
      const response = await callTool(name, args);
      expect(response.result.isError, name).toBe(true);
    }
  });

  it('requires usage_summary results as an object or a list of objects', async () => {
    for (const args of [{}, { results: null }, { results: 'x' }, { results: [42] }]) {
      const response = await callTool('usage_summary', args);
      expect(response.result.isError).toBe(true);
      expect(toolText(response)).toMatch(/results argument is required/);
    }
    const ok = await callTool('usage_summary', {
      results: [{ tokens: { markdown: 1500, rawHtml: 3000 } }],
      pricePerThousandTokens: 2,
    });
    expect(ok.result.isError).toBe(false);
    expect(JSON.parse(toolText(ok)).estimatedCost).toBe(3);
  });

  it('validates parse inputs: base64, ambiguity and types', async () => {
    const bad64 = await callTool('parse', { contentBase64: '!!!not-base64!!!' });
    expect(bad64.result.isError).toBe(true);
    expect(toolText(bad64)).toMatch(/not valid base64/);
    const both = await callTool('parse', {
      url: 'https://example.com/file.csv',
      content: 'a,b\n1,2',
    });
    expect(both.result.isError).toBe(true);
    expect(toolText(both)).toMatch(/only one of url, content and contentBase64/);
    const wrongType = await callTool('parse', { content: 42 });
    expect(wrongType.result.isError).toBe(true);
    expect(toolText(wrongType)).toMatch(/content argument must be a non-empty string/);
    const none = await callTool('parse', {});
    expect(none.result.isError).toBe(true);
    const good = await callTool('parse', {
      contentBase64: Buffer.from('name,price\nWidget,42\n', 'utf8').toString('base64'),
      filename: 'prices.csv',
    });
    expect(good.result.isError).toBe(false);
    expect(toolText(good)).toContain('Widget');
  });

  it('validates entities shapes', async () => {
    for (const extractions of [[null], ['North Peak'], [{ url: 'https://example.com/' }], [{ data: 'North Peak' }], []]) {
      const response = await callTool('entities', { extractions });
      expect(response.result.isError, JSON.stringify(extractions)).toBe(true);
      expect(toolText(response)).not.toMatch(/failed inside PageGlean/);
    }
    const ok = await callTool('entities', {
      extractions: [{ data: { name: 'North Peak Supply' } }, { data: { name: 'north peak supply ltd' } }],
    });
    expect(ok.result.isError).toBe(false);
    expect(toolText(ok)).toContain('North Peak Supply');
  });

  it('describes extract field types the parser accepts, and offers search apiKey', async () => {
    const list = await rpc('tools/list');
    const tools = list.result.tools;
    const extract = tools.find((tool: any) => tool.name === 'extract');
    expect(extract.description).not.toContain('integer');
    expect(extract.description).toContain('boolean');
    expect(extract.description).toContain('object');
    const search = tools.find((tool: any) => tool.name === 'search');
    expect(search.inputSchema.properties.apiKey.type).toBe('string');
    const speech = tools.find((tool: any) => tool.name === 'speech');
    expect(speech.inputSchema.properties.apiKey.type).toBe('string');
    // The no-key message names the apiKey field, and the field now
    // exists in the schema, so the instruction is not a dead end.
    const noKey = await callTool('search', { query: 'x', provider: 'brave' });
    expect(noKey.result.isError).toBe(true);
    expect(toolText(noKey)).toMatch(/apiKey field/);
  });
});
