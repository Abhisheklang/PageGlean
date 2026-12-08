import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, testConfig, type RunningApp } from './helpers.js';

const execFileAsync = promisify(execFile);
const RENDERER_PYTHON = process.env.PAGEGLEAN_RENDERER_PYTHON ?? 'python3';
const DRIVER = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'playground_proof.py',
);
const ADMIN_TOKEN = 'proof-admin-token';

async function rendererAvailable(): Promise<boolean> {
  try {
    await execFileAsync(RENDERER_PYTHON, ['-c', 'import playwright'], { timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

// A chat stub with a models list, in the shapes the schema builder
// asks for. The family variants (stub-chat, stub-chat-mini) exist so
// the Settings sub-model control has something to offer.
function startStub(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk as Buffer));
    request.on('end', () => {
      if (request.url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            data: [{ id: 'proof-chat:1b' }, { id: 'proof-chat:7b' }, { id: 'other-model' }],
          }),
        );
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const text = (body.messages as Array<{ content: string }>)
        .map((message) => message.content)
        .join('\n');
      let content: string;
      if (text.includes('Build an extraction schema for these fields')) {
        const fields: Record<string, unknown> = {};
        for (const match of text.matchAll(/^\d+\. (.+)$/gm)) {
          const description = (match[1] as string).trim();
          const name = description.replace(/[^a-z0-9]/gi, '').toLowerCase().replace(/^the/, '');
          fields[name || 'field'] = {
            type: description.includes('price') ? 'number' : 'string',
            description,
          };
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
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

// The whole playground proof: tour, Settings, guided prompts, error
// presentation, recents, dark mode, the app sections and the model
// choice, driven in Chromium by tests/playground_proof.py against
// four servers (plain, stub provider, keys required, rate limited).

let fixtures: FixtureServer;
let stub: { baseUrl: string; close: () => Promise<void> };
let plainApp: RunningApp;
let llmApp: RunningApp;
let keysApp: RunningApp;
let limitedApp: RunningApp;
let strictApp: RunningApp;
let browserReady = false;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  stub = await startStub();
  const base = {
    allowPrivateAddresses: true,
    rendererPython: RENDERER_PYTHON,
    adminToken: ADMIN_TOKEN,
  };
  const dataDir = () => mkdtempSync(path.join(tmpdir(), 'pageglean-proof-'));
  plainApp = await listenApp(
    testConfig({ ...base, rateLimitMax: 100_000, dataDir: dataDir() }),
  );
  llmApp = await listenApp(
    testConfig({
      ...base,
      rateLimitMax: 100_000,
      dataDir: dataDir(),
      llm: { baseUrl: stub.baseUrl, apiKey: 'stub-key', model: 'proof-chat:1b' },
    }),
  );
  keysApp = await listenApp(
    testConfig({ ...base, rateLimitMax: 100_000, dataDir: dataDir(), requireKeys: true }),
  );
  limitedApp = await listenApp(
    testConfig({ ...base, rateLimitMax: 3, dataDir: dataDir() }),
  );
  // No private addresses allowed: the destination policy is on, so
  // the blocked-address error presentation can be shown. This server
  // never needs the fixture site.
  strictApp = await listenApp(
    testConfig({ rateLimitMax: 100_000, dataDir: dataDir(), adminToken: ADMIN_TOKEN }),
  );
  browserReady = await rendererAvailable();
});

afterAll(async () => {
  await plainApp.close();
  await llmApp.close();
  await keysApp.close();
  await limitedApp.close();
  await strictApp.close();
  await stub.close();
  await fixtures.close();
});

describe('the playground proof in Chromium', () => {
  it('proves the tour, settings, prompts, errors, recents, theme and sections', async (context) => {
    if (!browserReady) {
      context.skip();
      return;
    }
    const shotsDir = process.env.PAGEGLEAN_PROOF_SHOTS ?? '/tmp/pageglean-proof-shots';
    const { stdout } = await execFileAsync(
      RENDERER_PYTHON,
      [
        DRIVER,
        plainApp.baseUrl,
        llmApp.baseUrl,
        keysApp.baseUrl,
        limitedApp.baseUrl,
        strictApp.baseUrl,
        fixtures.baseUrl,
        ADMIN_TOKEN,
        shotsDir,
      ],
      { timeout: 600_000, env: { ...process.env } },
    );
    const verdict = JSON.parse(stdout.trim().split('\n').pop() ?? '{}') as {
      ok: boolean;
      error?: string;
      checks?: string[];
    };
    expect(verdict.ok, verdict.error ?? 'driver reported failure').toBe(true);
  });
});
