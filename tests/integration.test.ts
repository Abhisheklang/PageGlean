import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, ConfigError } from '../src/config.js';
import { runCli, type CliIo } from '../src/cli.js';
import { PageGlean } from '../sdk/src/index.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, postJson, testConfig, waitForJob, type RunningApp } from './helpers.js';

// The integration seams between the feature batches: a file at a URL
// through the main scrape pipeline, speech output through a stub
// provider, the crawl script export on every surface, and the
// configuration summary naming the new layers. No test reaches a
// real provider; the speech stub answers with fixed audio bytes and
// records what it was sent.

const STUB_AUDIO = Buffer.from('stub-audio-bytes');

interface SpeechStub {
  baseUrl: string;
  calls: Array<{ authorization: string | undefined; body: any }>;
  close: () => Promise<void>;
}

function startSpeechStub(): Promise<SpeechStub> {
  const calls: SpeechStub['calls'] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk as Buffer));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      calls.push({ authorization: request.headers.authorization, body });
      if (body.input === 'make it fail') {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'stub failure' }));
        return;
      }
      response.writeHead(200, { 'content-type': 'audio/mpeg' });
      response.end(STUB_AUDIO);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        calls,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function startFileServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    if (request.url === '/items.csv') {
      response.writeHead(200, { 'content-type': 'text/csv' });
      response.end('name,moons\nEarth,1\nMars,2\n');
    } else if (request.url === '/data.json') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ planet: 'Earth', moons: 1 }));
    } else if (request.url === '/photo.png') {
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
      );
    } else if (request.url === '/missing.csv') {
      response.writeHead(404, { 'content-type': 'text/csv' });
      response.end('name,moons\n');
    } else {
      response.writeHead(404, { 'content-type': 'text/html' });
      response.end('<html><body>not here</body></html>');
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

let fixtures: FixtureServer;
let files: { baseUrl: string; close: () => Promise<void> };
let stub: SpeechStub;
let plainApp: RunningApp;
let speechApp: RunningApp;
let callerKeyApp: RunningApp;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  files = await startFileServer();
  stub = await startSpeechStub();
  const dataDir = () => mkdtempSync(path.join(tmpdir(), 'pageglean-integration-'));
  plainApp = await listenApp(
    testConfig({ allowPrivateAddresses: true, rateLimitMax: 100_000, dataDir: dataDir() }),
  );
  speechApp = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: dataDir(),
      speech: {
        baseUrl: stub.baseUrl,
        apiKey: 'operator-speech-key',
        model: 'stub-tts',
        voice: 'alloy',
      },
    }),
  );
  callerKeyApp = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: dataDir(),
      speech: { baseUrl: stub.baseUrl, apiKey: null, model: 'stub-tts', voice: 'nova' },
    }),
  );
});

afterAll(async () => {
  await plainApp.close();
  await speechApp.close();
  await callerKeyApp.close();
  await stub.close();
  await files.close();
  await fixtures.close();
});

describe('a file at a URL through POST /api/scrape', () => {
  it('reads a CSV through the parse pipeline, with its rows as data', async () => {
    const { status, json } = await postJson(plainApp.baseUrl, '/api/scrape', {
      url: `${files.baseUrl}/items.csv`,
    });
    expect(status).toBe(200);
    expect(json.file.format).toBe('csv');
    expect(json.file.filename).toBe('items.csv');
    expect(json.markdown).toContain('Earth');
    expect(json.file.data).toEqual({
      delimiter: ',',
      headers: ['name', 'moons'],
      rows: [
        { name: 'Earth', moons: '1' },
        { name: 'Mars', moons: '2' },
      ],
    });
    expect(json.warnings.join(' ')).toContain('served a csv file, not a page');
    expect(json.engine).toBe('fetch');
  });

  it('reads JSON as a file, not as page text', async () => {
    const { status, json } = await postJson(plainApp.baseUrl, '/api/scrape', {
      url: `${files.baseUrl}/data.json`,
    });
    expect(status).toBe(200);
    expect(json.file.format).toBe('json');
    expect(json.file.data).toEqual({ planet: 'Earth', moons: 1 });
  });

  it('answers an image with the plain OCR configuration message', async () => {
    const { status, json } = await postJson(plainApp.baseUrl, '/api/scrape', {
      url: `${files.baseUrl}/photo.png`,
    });
    expect(status).toBe(501);
    expect(json.error.code).toBe('OCR_NOT_CONFIGURED');
    expect(json.error.message).toContain('PAGEGLEAN_OCR_BASE_URL');
  });

  it('does not parse an error-status file body as a file', async () => {
    const { status, json } = await postJson(plainApp.baseUrl, '/api/scrape', {
      url: `${files.baseUrl}/missing.csv`,
    });
    expect(status).toBe(200);
    expect(json.status).toBe(404);
    expect(json.file).toBeUndefined();
  });

  it('still scrapes an ordinary page as a page', async () => {
    const { status, json } = await postJson(plainApp.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/article`,
    });
    expect(status).toBe(200);
    expect(json.file).toBeUndefined();
    expect(json.markdown).toContain('Gardens of the North');
  });
});

describe('POST /api/speech', () => {
  it('answers 501 with the settings to set when unconfigured', async () => {
    const { status, json } = await postJson(plainApp.baseUrl, '/api/speech', {
      text: 'Hello there.',
    });
    expect(status).toBe(501);
    expect(json.error.code).toBe('SPEECH_NOT_CONFIGURED');
    expect(json.error.message).toContain('PAGEGLEAN_SPEECH_BASE_URL');
    expect(json.error.message).toContain('PAGEGLEAN_SPEECH_MODEL');
  });

  it('returns the provider audio with model and voice headers', async () => {
    const before = stub.calls.length;
    const response = await fetch(`${speechApp.baseUrl}/api/speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Read this aloud.', voice: 'echo', format: 'mp3' }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('audio/mpeg');
    expect(response.headers.get('x-pageglean-speech-model')).toBe('stub-tts');
    expect(response.headers.get('x-pageglean-speech-voice')).toBe('echo');
    expect(Buffer.from(await response.arrayBuffer()).equals(STUB_AUDIO)).toBe(true);
    const call = stub.calls[before];
    expect(call?.authorization).toBe('Bearer operator-speech-key');
    expect(call?.body).toMatchObject({
      model: 'stub-tts',
      input: 'Read this aloud.',
      voice: 'echo',
      response_format: 'mp3',
    });
  });

  it('accepts a caller key when the operator set no key', async () => {
    const refused = await postJson(callerKeyApp.baseUrl, '/api/speech', { text: 'Hi.' });
    expect(refused.status).toBe(501);
    expect(refused.json.error.message).toContain('caller key');

    const before = stub.calls.length;
    const response = await fetch(`${callerKeyApp.baseUrl}/api/speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-speech-api-key': 'caller-key-1' },
      body: JSON.stringify({ text: 'Hi.' }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-pageglean-speech-voice')).toBe('nova');
    await response.arrayBuffer();
    expect(stub.calls[before]?.authorization).toBe('Bearer caller-key-1');
  });

  it('caps the text and reports a provider failure plainly', async () => {
    const tooLong = await postJson(speechApp.baseUrl, '/api/speech', {
      text: 'x'.repeat(4001),
    });
    expect(tooLong.status).toBe(413);
    expect(tooLong.json.error.code).toBe('PAYLOAD_TOO_LARGE');

    const failed = await postJson(speechApp.baseUrl, '/api/speech', {
      text: 'make it fail',
    });
    expect(failed.status).toBe(502);
    expect(failed.json.error.code).toBe('SPEECH_FAILED');
    expect(failed.json.error.message).not.toContain('operator-speech-key');
  });

  it('refuses a partial speech setup at startup', () => {
    expect(() => loadConfig({ PAGEGLEAN_SPEECH_API_KEY: 'only-a-key' })).toThrow(ConfigError);
    expect(() =>
      loadConfig({ PAGEGLEAN_SPEECH_BASE_URL: 'https://example.com/v1' }),
    ).toThrow(/PAGEGLEAN_SPEECH_MODEL/);
    const config = loadConfig({
      PAGEGLEAN_SPEECH_BASE_URL: 'https://example.com/v1/',
      PAGEGLEAN_SPEECH_MODEL: 'tts-1',
    });
    expect(config.speech).toMatchObject({ model: 'tts-1', voice: 'alloy', apiKey: null });
  });
});

describe('the crawl script export on every surface', () => {
  it('serves the script over HTTP, the CLI and the SDK', async () => {
    const started = await postJson(plainApp.baseUrl, '/api/crawl', {
      url: `${fixtures.baseUrl}/site/`,
      maxPages: 2,
      maxDepth: 1,
      strategy: 'dfs',
    });
    expect(started.status).toBe(202);
    const jobId = started.json.id as string;
    await waitForJob(plainApp.baseUrl, 'crawl', jobId);

    const response = await fetch(`${plainApp.baseUrl}/api/crawl/${jobId}/script`);
    expect(response.status).toBe(200);
    const script = await response.text();
    expect(script).toContain('Generated by PageGlean');
    expect(script).toContain('"strategy": "dfs"');

    const out: string[] = [];
    const io: CliIo = {
      stdout: (text) => out.push(text),
      stderr: () => undefined,
      env: { PAGEGLEAN_URL: plainApp.baseUrl },
    };
    expect(await runCli(['crawl-script', jobId], io)).toBe(0);
    expect(out.join('')).toContain('Generated by PageGlean');

    const client = new PageGlean({ baseUrl: plainApp.baseUrl });
    expect(await client.crawlScript(jobId)).toContain('Generated by PageGlean');
  }, 60_000);

  it('speaks through the CLI into a file and through the SDK', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pageglean-speech-cli-'));
    const outFile = path.join(dir, 'hello.mp3');
    const out: string[] = [];
    const io: CliIo = {
      stdout: (text) => out.push(text),
      stderr: () => undefined,
      env: { PAGEGLEAN_URL: speechApp.baseUrl },
    };
    expect(await runCli(['speech', 'Hello', 'from', 'the', 'cli', '--out', outFile], io)).toBe(0);
    expect(readFileSync(outFile).equals(STUB_AUDIO)).toBe(true);
    expect(out.join('')).toContain('stub-tts');

    const client = new PageGlean({ baseUrl: speechApp.baseUrl });
    const result = await client.speech('Hello from the SDK.');
    expect(Buffer.from(result.audio).equals(STUB_AUDIO)).toBe(true);
    expect(result.model).toBe('stub-tts');
    expect(result.voice).toBe('alloy');

    const plainClient = new PageGlean({ baseUrl: plainApp.baseUrl });
    await expect(plainClient.speech('Hello.')).rejects.toMatchObject({
      code: 'SPEECH_NOT_CONFIGURED',
      status: 501,
    });
  });
});

describe('the configuration summary', () => {
  it('names the new layers without addresses or keys', async () => {
    const response = await fetch(`${speechApp.baseUrl}/api/config/summary`);
    const text = await response.text();
    expect(text).not.toContain('operator-speech-key');
    expect(text).not.toContain('127.0.0.1');
    const summary = JSON.parse(text);
    expect(summary.speech).toMatchObject({
      configured: true,
      model: 'stub-tts',
      voice: 'alloy',
      callerKeyAccepted: true,
    });
    expect(summary.ocr.configured).toBe(false);
    expect(summary.search.providers).toContain('bing');
    expect(summary.browser.engine).toBe('chromium');
    expect(summary.crawl.maxPages).toBe(1000);
    expect(summary.jobs.persist).toBe(true);
  });
});

describe('the MCP speech and crawl_script tools', () => {
  it('speaks through the stub and exports a crawl script', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'pageglean-mcp-integration-'));
    const child: ChildProcessWithoutNullStreams = spawn(
      process.execPath,
      ['--import', 'tsx', 'src/mcp.ts'],
      {
        cwd: path.resolve(__dirname, '..'),
        env: {
          ...process.env,
          PAGEGLEAN_ALLOW_PRIVATE: '1',
          PAGEGLEAN_DATA_DIR: dataDir,
          PAGEGLEAN_SNAPSHOTS: '0',
          PAGEGLEAN_SPEECH_BASE_URL: stub.baseUrl,
          PAGEGLEAN_SPEECH_API_KEY: 'operator-speech-key',
          PAGEGLEAN_SPEECH_MODEL: 'stub-tts',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let nextId = 1;
    let buffer = '';
    const pending = new Map<number, (value: any) => void>();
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
          pending.get(message.id)?.(message);
          pending.delete(message.id);
        }
      }
    });
    const rpc = (method: string, params?: Record<string, unknown>): Promise<any> => {
      const id = nextId;
      nextId += 1;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    };
    try {
      await rpc('initialize', { protocolVersion: '2025-03-26' });
      const spoken = await rpc('tools/call', {
        name: 'speech',
        arguments: { text: 'Hello from MCP.' },
      });
      expect(spoken.result.isError).toBe(false);
      const speechPayload = JSON.parse(spoken.result.content[0].text);
      expect(Buffer.from(speechPayload.audioBase64, 'base64').equals(STUB_AUDIO)).toBe(true);
      expect(speechPayload.model).toBe('stub-tts');

      const started = await rpc('tools/call', {
        name: 'crawl_start',
        arguments: { url: `${fixtures.baseUrl}/site/`, maxPages: 2, strategy: 'bfs' },
      });
      const { jobId } = JSON.parse(started.result.content[0].text);
      const exported = await rpc('tools/call', {
        name: 'crawl_script',
        arguments: { jobId },
      });
      expect(exported.result.isError).toBe(false);
      const scriptPayload = JSON.parse(exported.result.content[0].text);
      expect(scriptPayload.script).toContain('Generated by PageGlean');
      expect(scriptPayload.script).toContain('"strategy": "bfs"');
    } finally {
      child.stdin.end();
      child.kill();
    }
  }, 60_000);
});
