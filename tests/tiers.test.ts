import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TierWindow } from '../src/security/tiers.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

const execFileAsync = promisify(execFile);
const RENDERER_PYTHON = process.env.PAGEGLEAN_RENDERER_PYTHON ?? 'python3';

async function rendererAvailable(): Promise<boolean> {
  try {
    await execFileAsync(RENDERER_PYTHON, ['-c', 'import playwright'], { timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

describe('TierWindow', () => {
  it('counts hits inside the window and forgets them as they age out', () => {
    const tier = new TierWindow(3);
    const start = 1_000_000;
    tier.record('a', start);
    tier.record('a', start + 1000);
    expect(tier.exceeded('a', start + 2000)).toBe(false);
    tier.record('a', start + 2000);
    expect(tier.exceeded('a', start + 2000)).toBe(true);
    expect(tier.retryAfterSeconds('a', start + 2000)).toBe(58);
    // A minute after the first hit, only two hits remain in the window.
    expect(tier.exceeded('a', start + 60_001)).toBe(false);
    expect(tier.count('b', start)).toBe(0);
  });
});

describe('the blocked-address tier', () => {
  let app: RunningApp;

  beforeAll(async () => {
    app = await listenApp(
      testConfig({ allowPrivateAddresses: false, blockedLimitMax: 3, rateLimitMax: 100_000 }),
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers 429 on every data endpoint once the blocked budget is spent', async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const blocked = await postJson(app.baseUrl, '/api/scrape', {
        url: 'http://127.0.0.1:9999/secret',
      });
      expect(blocked.status).toBe(400);
      expect(blocked.json.error.code).toBe('BLOCKED_ADDRESS');
    }
    const limited = await postJson(app.baseUrl, '/api/scrape', {
      url: 'http://127.0.0.1:9999/secret',
    });
    expect(limited.status).toBe(429);
    expect(limited.json.error.code).toBe('RATE_LIMITED');
    const mapLimited = await postJson(app.baseUrl, '/api/map', {
      url: 'http://127.0.0.1:9999/secret',
    });
    expect(mapLimited.status).toBe(429);
    // The health endpoint is not a data endpoint and stays up.
    const health = await fetch(`${app.baseUrl}/health`);
    expect(health.status).toBe(200);
  });
});

describe('the browser tier', () => {
  let fixtures: FixtureServer;
  let app: RunningApp;
  let browserReady = false;

  beforeAll(async () => {
    fixtures = await startFixtureServer();
    browserReady = await rendererAvailable();
    app = await listenApp(
      testConfig({
        allowPrivateAddresses: true,
        browserLimitMax: 2,
        rateLimitMax: 100_000,
        rendererPython: RENDERER_PYTHON,
      }),
    );
  });

  afterAll(async () => {
    await app.close();
    await fixtures.close();
  });

  it('refuses further scrapes once the source has spent its browser allowance', async (context) => {
    if (!browserReady) {
      context.skip();
      return;
    }
    // The /js fixture page has almost no text in its HTML, so every
    // scrape of it escalates to the browser.
    for (let run = 0; run < 2; run += 1) {
      const scraped = await postJson(app.baseUrl, '/api/scrape', {
        url: `${fixtures.baseUrl}/js`,
      });
      expect(scraped.status).toBe(200);
      expect(scraped.json.engine).toBe('browser');
    }
    const limited = await postJson(app.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/article`,
    });
    expect(limited.status).toBe(429);
    expect(limited.json.error.code).toBe('RATE_LIMITED');
  });
});
