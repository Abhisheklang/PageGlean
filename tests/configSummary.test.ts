import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, postJson, testConfig, waitForJob, type RunningApp } from './helpers.js';

// The configuration summary behind the playground's Settings view,
// the per-request model override, and the job list. The provider is
// a local stub that serves a models list and chat completions in the
// schema-building shape; no test reaches a real provider. The stub's
// key is a sentinel: the summary must never contain it.

const STUB_KEY = ['stub', 'secret', 'key', 'sentinel'].join('-');

interface Stub {
  baseUrl: string;
  lastChatModel: string | null;
  close: () => Promise<void>;
}

function startStub(): Promise<Stub> {
  const state = { lastChatModel: null as string | null };
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk as Buffer));
    request.on('end', () => {
      if (request.url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            data: [{ id: 'stub-chat' }, { id: 'stub-chat-mini' }, { id: 'other-model' }],
          }),
        );
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      state.lastChatModel = body.model;
      const text = (body.messages as Array<{ content: string }>)
        .map((message) => message.content)
        .join('\n');
      let content: string;
      if (text.includes('Build an extraction schema for these fields')) {
        const fields: Record<string, unknown> = {};
        for (const match of text.matchAll(/^\d+\. (.+)$/gm)) {
          const description = (match[1] as string).trim();
          const name = description.replace(/[^a-z0-9]/gi, '').toLowerCase().replace(/^the/, '');
          fields[name || 'field'] = { type: 'string', description };
        }
        content = JSON.stringify({ type: 'object', fields });
      } else {
        content = 'The stub answer [1].';
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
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
        get lastChatModel() {
          return state.lastChatModel;
        },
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
let plainApp: RunningApp;
let llmApp: RunningApp;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  stub = await startStub();
  const dataDir = () => mkdtempSync(path.join(tmpdir(), 'pageglean-summary-'));
  plainApp = await listenApp(
    testConfig({ allowPrivateAddresses: true, rateLimitMax: 100_000, dataDir: dataDir() }),
  );
  llmApp = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: dataDir(),
      llm: { baseUrl: stub.baseUrl, apiKey: ['stub', 'secret', 'key', 'sentinel'].join('-'), model: 'stub-chat' },
    }),
  );
});

afterAll(async () => {
  await plainApp.close();
  await llmApp.close();
  await stub.close();
  await fixtures.close();
});

describe('GET /api/config/summary', () => {
  it('reports no providers on a plain server', async () => {
    const response = await fetch(`${plainApp.baseUrl}/api/config/summary`);
    expect(response.status).toBe(200);
    const summary: any = await response.json();
    expect(summary.llm).toEqual({ configured: false });
    expect(summary.embeddings).toEqual({ configured: false });
    expect(summary.transcription).toEqual({ configured: false });
    expect(summary.requireKeys).toBe(false);
    expect(summary.adminConfigured).toBe(false);
  });

  it('names the provider and its models, and never the key', async () => {
    const response = await fetch(`${llmApp.baseUrl}/api/config/summary`);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(STUB_KEY);
    const summary: any = JSON.parse(text);
    expect(summary.llm.configured).toBe(true);
    expect(summary.llm.provider).toBe('custom endpoint');
    expect(summary.llm.model).toBe('stub-chat');
    expect(summary.llm.models).toEqual(['stub-chat', 'stub-chat-mini', 'other-model']);
  });
});

describe('the per-request model override', () => {
  it('is refused plainly when no provider is configured', async () => {
    const extract = await postJson(plainApp.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      fields: ['the price'],
      model: 'stub-chat-mini',
    });
    expect(extract.status).toBe(400);
    expect(extract.json.error.code).toBe('MODEL_NOT_CONFIGURED');

    const ask = await postJson(plainApp.baseUrl, '/api/ask', {
      question: 'What is this?',
      snapshotIds: ['anything'],
      model: 'stub-chat-mini',
    });
    expect(ask.status).toBe(400);
    expect(ask.json.error.code).toBe('MODEL_NOT_CONFIGURED');

    const infer = await postJson(plainApp.baseUrl, '/api/infer-schema', {
      url: `${fixtures.baseUrl}/product`,
      model: 'stub-chat-mini',
    });
    expect(infer.status).toBe(400);
    expect(infer.json.error.code).toBe('MODEL_NOT_CONFIGURED');
  });

  it('is refused when sent with a schema instead of plain-word fields', async () => {
    const extract = await postJson(llmApp.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      schema: { type: 'object', fields: { price: { type: 'number' } } },
      model: 'stub-chat-mini',
    });
    expect(extract.status).toBe(400);
    expect(extract.json.error.code).toBe('INVALID_REQUEST');
    expect(extract.json.error.message).toContain('plain words');
  });

  it('sends the chosen model to the provider and records it in the answer', async () => {
    const extract = await postJson(llmApp.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      fields: ['the price'],
      model: 'stub-chat-mini',
    });
    expect(extract.status).toBe(200);
    expect(extract.json.schemaSource).toBe('provider');
    expect(extract.json.modelUsed).toBe('stub-chat-mini');
    expect(stub.lastChatModel).toBe('stub-chat-mini');
  });

  it('records the configured model when no override is sent', async () => {
    const infer = await postJson(llmApp.baseUrl, '/api/infer-schema', {
      url: `${fixtures.baseUrl}/product`,
    });
    expect(infer.status).toBe(200);
    if (infer.json.schemaSource === 'provider') {
      expect(infer.json.model).toBe('stub-chat');
    }
  });
});

describe('GET /api/jobs', () => {
  it('lists jobs across kinds, newest first', async () => {
    const empty = await fetch(`${plainApp.baseUrl}/api/jobs`);
    const emptyJson: any = await empty.json();
    expect(emptyJson).toEqual({ jobs: [], count: 0 });

    const started = await postJson(plainApp.baseUrl, '/api/crawl', {
      url: `${fixtures.baseUrl}/`,
      maxPages: 3,
      maxDepth: 1,
    });
    expect(started.status).toBe(202);
    await waitForJob(plainApp.baseUrl, 'crawl', started.json.id);

    const listed = await fetch(`${plainApp.baseUrl}/api/jobs`);
    const listJson: any = await listed.json();
    expect(listJson.count).toBe(1);
    expect(listJson.jobs[0].id).toBe(started.json.id);
    expect(listJson.jobs[0].kind).toBe('crawl');
    expect(listJson.jobs[0].status).toBe('done');
    expect(listJson.jobs[0].seedUrl).toBe(`${fixtures.baseUrl}/`);
  });
});
