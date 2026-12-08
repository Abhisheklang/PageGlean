import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';

function testConfig(overrides: Partial<AppConfig>): AppConfig {
  return { ...loadConfig({}), hostMinIntervalMs: 0, ...overrides };
}

interface RunningApp {
  baseUrl: string;
  close: () => Promise<void>;
}

function listen(config: AppConfig): Promise<RunningApp> {
  const app = createApp(config);
  return new Promise((resolve) => {
    const server: Server = app.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

async function postScrape(baseUrl: string, body: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}/api/scrape`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

let fixtures: FixtureServer;
let strictApp: RunningApp;
let localApp: RunningApp;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  strictApp = await listen(testConfig({ allowPrivateAddresses: false }));
  localApp = await listen(testConfig({ allowPrivateAddresses: true }));
});

afterAll(async () => {
  await strictApp.close();
  await localApp.close();
  await fixtures.close();
});

describe('the HTTP API', () => {
  it('serves the playground page at /', async () => {
    const response = await fetch(`${strictApp.baseUrl}/`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('<title>PageGlean</title>');
    expect(html).toContain('for="url-input"');
  });

  it('answers /health', async () => {
    const response = await fetch(`${strictApp.baseUrl}/health`);
    expect(response.status).toBe(200);
    const json = (await response.json()) as { ok: boolean };
    expect(json.ok).toBe(true);
    // Liveness only: no version or other build detail is served here.
    expect(Object.keys(json)).toEqual(['ok']);
  });

  it('rejects a body with no url', async () => {
    const { status, json } = await postScrape(strictApp.baseUrl, {});
    expect(status).toBe(400);
    expect(json.error.code).toBe('INVALID_REQUEST');
  });

  it('rejects a non-string url', async () => {
    const { status, json } = await postScrape(strictApp.baseUrl, { url: 42 });
    expect(status).toBe(400);
    expect(json.error.code).toBe('INVALID_REQUEST');
  });

  it('blocks a private address by default', async () => {
    const { status, json } = await postScrape(strictApp.baseUrl, { url: `${fixtures.baseUrl}/article` });
    expect(status).toBe(400);
    expect(json.error.code).toBe('BLOCKED_ADDRESS');
  });

  it('scrapes the fixture article when local addresses are allowed', async () => {
    const { status, json } = await postScrape(localApp.baseUrl, { url: `${fixtures.baseUrl}/article` });
    expect(status).toBe(200);
    expect(json.engine).toBe('fetch');
    expect(json.markdown).toContain('Gardens of the North');
    expect(json.tokens.savedPercent).toBeGreaterThan(0);
  });
});
