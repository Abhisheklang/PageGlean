import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chunkText } from '../src/embeddings/client.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

// Embeddings output: a local stub endpoint returns known vectors;
// the scrape and extract responses must carry them unchanged, with
// the model name recorded. Unconfigured, the responses carry a plain
// warning and no vectors.

const KNOWN_VECTORS = [
  [0.1, 0.2, 0.3],
  [0.4, 0.5, 0.6],
  [0.7, 0.8, 0.9],
];

interface Stub {
  baseUrl: string;
  seen: Array<{ authorization: string | undefined; body: any }>;
  close: () => Promise<void>;
}

function startStub(): Promise<Stub> {
  const seen: Stub['seen'] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk as Buffer));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seen.push({ authorization: request.headers.authorization, body });
      const inputs: unknown[] = Array.isArray(body.input) ? body.input : [body.input];
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          object: 'list',
          data: inputs.map((_, index) => ({
            object: 'embedding',
            index,
            embedding: KNOWN_VECTORS[index % KNOWN_VECTORS.length],
          })),
          model: body.model,
        }),
      );
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        seen,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

let fixtures: FixtureServer;
let stub: Stub;
let configuredApp: RunningApp;
let plainApp: RunningApp;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  stub = await startStub();
  configuredApp = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-embeddings-')),
      embeddings: { baseUrl: stub.baseUrl, apiKey: 'stub-key', model: 'stub-embed-v1' },
    }),
  );
  plainApp = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-embeddings-off-')),
    }),
  );
});

afterAll(async () => {
  await configuredApp.close();
  await plainApp.close();
  await stub.close();
  await fixtures.close();
});

describe('scrape embeddings', () => {
  it('returns the endpoint vectors unchanged, with the model name recorded', async () => {
    const before = stub.seen.length;
    const result = await postJson(configuredApp.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/article`,
      includeEmbeddings: true,
    });
    expect(result.status).toBe(200);
    expect(result.json.embeddings.model).toBe('stub-embed-v1');
    expect(result.json.embeddings.chunks.length).toBeGreaterThanOrEqual(1);
    expect(result.json.embeddings.chunks[0].vector).toEqual(KNOWN_VECTORS[0]);
    expect(result.json.embeddings.chunks[0].index).toBe(0);
    const call = stub.seen[before];
    expect(call?.authorization).toBe('Bearer stub-key');
    expect(call?.body.model).toBe('stub-embed-v1');
    expect(Array.isArray(call?.body.input)).toBe(true);
    expect(call?.body.input[0]).toContain('Gardens of the North');
  });

  it('sends nothing to the endpoint when embeddings are not asked for', async () => {
    const before = stub.seen.length;
    const result = await postJson(configuredApp.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/article`,
    });
    expect(result.status).toBe(200);
    expect(result.json.embeddings).toBeUndefined();
    expect(stub.seen.length).toBe(before);
  });

  it('warns plainly and returns no vectors when no endpoint is configured', async () => {
    const result = await postJson(plainApp.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/article`,
      includeEmbeddings: true,
    });
    expect(result.status).toBe(200);
    expect(result.json.embeddings).toBeUndefined();
    const warnings: string[] = result.json.warnings;
    expect(warnings.some((warning) => warning.includes('PAGEGLEAN_EMBEDDINGS_BASE_URL'))).toBe(true);
    expect(result.json.markdown).toContain('Gardens of the North');
  });
});

describe('extract embeddings', () => {
  it('embeds the source page text alongside the extraction', async () => {
    const result = await postJson(configuredApp.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      schema: { type: 'object', fields: { price: { type: 'number' } } },
      includeEmbeddings: true,
    });
    expect(result.status).toBe(200);
    expect(result.json.data.price).toBe(129.95);
    expect(result.json.embeddings.model).toBe('stub-embed-v1');
    expect(result.json.embeddings.chunks[0].vector).toEqual(KNOWN_VECTORS[0]);
  });

  it('warns plainly on an unconfigured server', async () => {
    const result = await postJson(plainApp.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      schema: { type: 'object', fields: { price: { type: 'number' } } },
      includeEmbeddings: true,
    });
    expect(result.status).toBe(200);
    expect(result.json.embeddings).toBeUndefined();
    expect(
      (result.json.warnings as string[]).some((warning) =>
        warning.includes('no embeddings endpoint is configured'),
      ),
    ).toBe(true);
  });
});

describe('chunking', () => {
  it('keeps short text in one chunk and splits long text at boundaries', () => {
    expect(chunkText('short text')).toEqual(['short text']);
    const long = `${'a'.repeat(5000)}\n\n${'b'.repeat(5000)}`;
    const chunks = chunkText(long);
    expect(chunks.length).toBe(2);
    expect(chunks[0]).toBe('a'.repeat(5000));
    expect(chunks[1]).toBe('b'.repeat(5000));
  });
});
