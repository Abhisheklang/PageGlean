import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import {
  jobResults,
  listenApp,
  postJson,
  testConfig,
  waitForJob,
  type RunningApp,
} from './helpers.js';

// The language model endpoints against the fixture site: schema
// inference with its extraction round trip, plain-language fields on
// both routes, ask-a-crawl in extractive and provider modes, and
// entity clean-up. The provider is a local stub that answers chat
// completions in the shapes the features ask for; no test reaches a
// real provider.

interface ChatStub {
  baseUrl: string;
  calls: number;
  close: () => Promise<void>;
}

function startChatStub(): Promise<ChatStub> {
  const state = { calls: 0 };
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk as Buffer));
    request.on('end', () => {
      state.calls += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const text = (body.messages as Array<{ content: string }>)
        .map((message) => message.content)
        .join('\n');
      let content: string;
      if (text.includes('Build an extraction schema for these fields')) {
        const known: Record<string, { type: string }> = {
          'the price': { type: 'number' },
          'the rating': { type: 'number' },
          'whether it is in stock': { type: 'boolean' },
        };
        const names: Record<string, string> = {
          'the price': 'price',
          'the rating': 'rating',
          'whether it is in stock': 'inStock',
        };
        const fields: Record<string, unknown> = {};
        for (const match of text.matchAll(/^\d+\. (.+)$/gm)) {
          const description = (match[1] as string).trim();
          const name = names[description] ?? description.replace(/[^a-z0-9]/gi, '').toLowerCase();
          fields[name] = { ...(known[description] ?? { type: 'string' }), description };
        }
        content = JSON.stringify({ type: 'object', fields });
      } else if (text.includes('inferred from the structured data')) {
        const userMessage = (body.messages as Array<{ role: string; content: string }>).find(
          (message) => message.role === 'user',
        ) as { content: string };
        const start = userMessage.content.lastIndexOf('\n{');
        const schema = JSON.parse(userMessage.content.slice(start + 1));
        const describe = (fields: Record<string, any>): void => {
          for (const spec of Object.values(fields)) {
            if (spec.type === 'object' && spec.fields) describe(spec.fields);
            else spec.description = 'A field the stub described.';
          }
        };
        describe(schema.fields);
        content = JSON.stringify(schema);
      } else {
        content = 'The stub synthesis, drawn from the passages [1].';
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content } }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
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
        get calls() {
          return state.calls;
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
let chatStub: ChatStub;
let plainApp: RunningApp;
let llmApp: RunningApp;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  chatStub = await startChatStub();
  plainApp = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-llm-api-')),
    }),
  );
  llmApp = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-llm-api-provider-')),
      llm: { baseUrl: chatStub.baseUrl, apiKey: 'stub-llm-key', model: 'stub-chat' },
    }),
  );
});

afterAll(async () => {
  await plainApp.close();
  await llmApp.close();
  await chatStub.close();
  await fixtures.close();
});

describe('POST /api/infer-schema', () => {
  it('infers deterministically and the schema extracts the known values back', async () => {
    const inferred = await postJson(plainApp.baseUrl, '/api/infer-schema', {
      url: `${fixtures.baseUrl}/product`,
    });
    expect(inferred.status).toBe(200);
    expect(inferred.json.schemaSource).toBe('deterministic');
    expect(inferred.json.schema.fields.name).toEqual({ type: 'string' });
    expect(inferred.json.schema.fields.offers.fields.price).toEqual({ type: 'number' });

    const extracted = await postJson(plainApp.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      schema: inferred.json.schema,
    });
    expect(extracted.status).toBe(200);
    expect(extracted.json.data.name).toBe('Trail Boots');
    expect(extracted.json.data.offers.price).toBe(129.95);
    expect(extracted.json.data.rating).toBe(4.5);
    expect(extracted.json.data.material).toBe('Full-grain leather');
  });

  it('infers from a stored snapshot', async () => {
    const scrape = await postJson(plainApp.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/product`,
    });
    const inferred = await postJson(plainApp.baseUrl, '/api/infer-schema', {
      snapshotId: scrape.json.snapshotId,
    });
    expect(inferred.status).toBe(200);
    expect(inferred.json.snapshotId).toBe(scrape.json.snapshotId);
    expect(inferred.json.schema.fields.name).toEqual({ type: 'string' });
  });

  it('refuses a page with no structured data, in plain words', async () => {
    const result = await postJson(plainApp.baseUrl, '/api/infer-schema', {
      url: `${fixtures.baseUrl}/article`,
    });
    expect(result.status).toBe(400);
    expect(result.json.error.code).toBe('NO_STRUCTURED_DATA');
    expect(result.json.error.message).toContain('JSON-LD');
  });

  it('records the provider route when a provider refines the schema', async () => {
    const inferred = await postJson(llmApp.baseUrl, '/api/infer-schema', {
      url: `${fixtures.baseUrl}/product`,
    });
    expect(inferred.status).toBe(200);
    expect(inferred.json.schemaSource).toBe('provider');
    expect(inferred.json.schema.fields.name.description).toBe('A field the stub described.');
    expect(inferred.json.usage).toEqual({ promptTokens: 5, completionTokens: 3, totalTokens: 8 });

    const extracted = await postJson(llmApp.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      schema: inferred.json.schema,
    });
    expect(extracted.json.data.offers.price).toBe(129.95);
  });
});

describe('plain-language fields on /api/extract', () => {
  it('builds the schema deterministically with no provider configured', async () => {
    const result = await postJson(plainApp.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      fields: ['the price', 'the rating', 'whether it is in stock'],
    });
    expect(result.status).toBe(200);
    expect(result.json.schemaSource).toBe('deterministic');
    expect(result.json.data.price).toBe(129.95);
    expect(result.json.data.rating).toBe(4.5);
    expect(result.json.data.inStock).toBe(true);
  });

  it('records the provider route when a provider builds the schema', async () => {
    const result = await postJson(llmApp.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      fields: ['the price', 'whether it is in stock'],
    });
    expect(result.status).toBe(200);
    expect(result.json.schemaSource).toBe('provider');
    expect(result.json.providerUsage).toEqual({
      promptTokens: 5,
      completionTokens: 3,
      totalTokens: 8,
    });
    expect(result.json.data.price).toBe(129.95);
    expect(result.json.data.inStock).toBe(true);
  });

  it('refuses a schema and fields together', async () => {
    const result = await postJson(plainApp.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      schema: { type: 'object', fields: { price: { type: 'number' } } },
      fields: ['the price'],
    });
    expect(result.status).toBe(400);
    expect(result.json.error.message).toContain('not both');
  });
});

async function scrapeSnapshotIds(app: RunningApp, paths: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const pagePath of paths) {
    const scrape = await postJson(app.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}${pagePath}`,
    });
    expect(scrape.status).toBe(200);
    ids.push(scrape.json.snapshotId as string);
  }
  return ids;
}

describe('POST /api/ask', () => {
  it('answers extractively with cited passages when no provider is configured', async () => {
    const ids = await scrapeSnapshotIds(plainApp, ['/goal/gardens', '/goal/office']);
    const result = await postJson(plainApp.baseUrl, '/api/ask', {
      question: 'What planting advice is given for northern gardens?',
      snapshotIds: ids,
    });
    expect(result.status).toBe(200);
    expect(result.json.answerSource).toBe('extractive');
    expect(result.json.answer).toBeNull();
    expect(result.json.note).toContain('PAGEGLEAN_LLM_BASE_URL');
    expect(result.json.passages.length).toBeGreaterThanOrEqual(1);
    const top = result.json.passages[0];
    expect(top.url).toBe(`${fixtures.baseUrl}/goal/gardens`);
    expect(top.snapshotId).toBe(ids[0]);
    expect(top.text).toContain('northern garden');
  });

  it('says the material does not cover a question nothing matches', async () => {
    const ids = await scrapeSnapshotIds(plainApp, ['/goal/gardens']);
    const callsBefore = chatStub.calls;
    const result = await postJson(plainApp.baseUrl, '/api/ask', {
      question: 'How do I repair a bicycle chain?',
      snapshotIds: ids,
    });
    expect(result.status).toBe(200);
    expect(result.json.passages).toEqual([]);
    expect(result.json.answer).toBeNull();
    expect(result.json.note).toContain('does not cover');
    expect(chatStub.calls).toBe(callsBefore);
  });

  it('synthesises with a provider and keeps the same citations', async () => {
    const ids = await scrapeSnapshotIds(llmApp, ['/goal/gardens', '/goal/office']);
    const result = await postJson(llmApp.baseUrl, '/api/ask', {
      question: 'What planting advice is given for northern gardens?',
      snapshotIds: ids,
    });
    expect(result.status).toBe(200);
    expect(result.json.answerSource).toBe('provider');
    expect(result.json.answer).toContain('stub synthesis');
    expect(result.json.passages[0].url).toBe(`${fixtures.baseUrl}/goal/gardens`);
    expect(result.json.passages[0].snapshotId).toBe(ids[0]);
    expect(result.json.usage.totalTokens).toBe(8);
  });

  it('answers from a finished crawl job', async () => {
    const started = await postJson(plainApp.baseUrl, '/api/crawl', {
      url: `${fixtures.baseUrl}/goal/`,
      goal: 'northern gardens planting',
      maxPages: 3,
      maxDepth: 1,
    });
    expect(started.status).toBe(202);
    const summary = await waitForJob(plainApp.baseUrl, 'crawl', started.json.id);
    expect(summary.status).toBe('done');
    const result = await postJson(plainApp.baseUrl, '/api/ask', {
      question: 'When should tender crops be planted in a northern garden?',
      crawlJobId: started.json.id,
    });
    expect(result.status).toBe(200);
    expect(result.json.passages.length).toBeGreaterThanOrEqual(1);
    expect(result.json.passages[0].url).toBe(`${fixtures.baseUrl}/goal/gardens`);
  });

  it('refuses an unknown job plainly', async () => {
    const result = await postJson(plainApp.baseUrl, '/api/ask', {
      question: 'Anything?',
      crawlJobId: 'no-such-job',
    });
    expect(result.status).toBe(404);
    expect(result.json.error.code).toBe('JOB_NOT_FOUND');
  });
});

describe('POST /api/entities', () => {
  it('groups spelling variants under the most common spelling', async () => {
    const result = await postJson(plainApp.baseUrl, '/api/entities', {
      extractions: [
        { url: 'http://a.example/p1', data: { brand: 'North Peak Supply' } },
        { url: 'http://b.example/p2', data: { brand: 'north peak supply.' } },
        { url: 'http://c.example/p3', data: { brand: 'North Peak Supply Ltd' } },
        { url: 'http://d.example/p4', data: { brand: 'Other Boots Co' } },
      ],
    });
    expect(result.status).toBe(200);
    expect(result.json.sourcesUsed).toBe(4);
    const groups = result.json.fields.brand;
    expect(groups).toHaveLength(2);
    expect(groups[0].canonical).toBe('North Peak Supply');
    expect(groups[0].count).toBe(3);
    expect(groups[0].urls).toHaveLength(3);
    expect(groups[0].variants.map((variant: any) => variant.value)).toContain('North Peak Supply Ltd');
    expect(groups[1].canonical).toBe('Other Boots Co');
  });

  it('cleans up the pages of a job by extracting from their snapshots', async () => {
    const started = await postJson(plainApp.baseUrl, '/api/batch', {
      urls: [`${fixtures.baseUrl}/product`, `${fixtures.baseUrl}/product`],
    });
    expect(started.status).toBe(202);
    const summary = await waitForJob(plainApp.baseUrl, 'batch', started.json.id);
    expect(summary.status).toBe('done');
    const results = await jobResults(plainApp.baseUrl, 'batch', started.json.id);
    expect(results.pages).toHaveLength(2);

    const result = await postJson(plainApp.baseUrl, '/api/entities', {
      crawlJobId: started.json.id,
      schema: { type: 'object', fields: { name: { type: 'string' } } },
    });
    expect(result.status).toBe(200);
    expect(result.json.sourcesUsed).toBe(2);
    expect(result.json.fields.name).toHaveLength(1);
    expect(result.json.fields.name[0].canonical).toBe('Trail Boots');
    expect(result.json.fields.name[0].count).toBe(2);
  });

  it('requires a schema with a job ID', async () => {
    const result = await postJson(plainApp.baseUrl, '/api/entities', {
      crawlJobId: 'whatever',
    });
    expect(result.status).toBe(400);
    expect(result.json.error.message).toContain('schema');
  });
});
