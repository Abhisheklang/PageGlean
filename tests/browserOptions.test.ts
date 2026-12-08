import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ScrapeService } from '../src/scrape/service.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

const execFileAsync = promisify(execFile);
const home = process.env.HOME ?? '';
const PW_PYTHON = `${home}/workspace/tools/pwenv/bin/python`;

async function rendererAvailable(): Promise<boolean> {
  try {
    await execFileAsync(PW_PYTHON, ['-c', 'import playwright'], { timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

let fixtures: FixtureServer;
let browserReady = false;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  browserReady = await rendererAvailable();
});

afterAll(async () => {
  await fixtures.close();
});

function browserService(): ScrapeService {
  return new ScrapeService(
    testConfig({ allowPrivateAddresses: true, rendererPython: PW_PYTHON }),
  );
}

describe('scrape with browser actions', () => {
  it('runs type and click actions before reading the page', async (context) => {
    if (!browserReady) {
      context.skip();
      return;
    }
    const service = browserService();
    const result = await service.scrape(`${fixtures.baseUrl}/actions`, {
      actions: [
        { type: 'type', selector: '#name-input', text: 'Ada' },
        { type: 'click', selector: '#reveal-btn' },
      ],
    });
    expect(result.engine).toBe('browser');
    expect(result.actionResults).toEqual([
      { type: 'type', ok: true },
      { type: 'click', ok: true },
    ]);
    expect(result.markdown).toContain('Hello, Ada.');
    expect(result.markdown).toContain('FJORD-7');
  });

  it('reports a failed action in the results and the warnings, and still reads the page', async (context) => {
    if (!browserReady) {
      context.skip();
      return;
    }
    const service = browserService();
    const result = await service.scrape(`${fixtures.baseUrl}/actions`, {
      actions: [{ type: 'click', selector: '#no-such-button' }],
    });
    expect(result.actionResults).toHaveLength(1);
    expect(result.actionResults?.[0]?.ok).toBe(false);
    expect(result.warnings.some((warning) => warning.includes('did not complete'))).toBe(true);
    expect(result.markdown).toContain('Members Area');
    expect(result.markdown).not.toContain('FJORD-7');
  });
});

describe('scrape with a screenshot', () => {
  it('returns a real PNG of the fixture page at the viewport size', async (context) => {
    if (!browserReady) {
      context.skip();
      return;
    }
    const service = browserService();
    const result = await service.scrape(`${fixtures.baseUrl}/article`, {
      includeScreenshot: true,
    });
    expect(result.engine).toBe('browser');
    expect(typeof result.screenshot).toBe('string');
    const png = Buffer.from(result.screenshot as string, 'base64');
    // The PNG signature, then the IHDR width and height.
    expect([...png.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(png.readUInt32BE(16)).toBe(1280);
    expect(png.readUInt32BE(20)).toBe(720);
    expect(result.screenshotBytes).toBe(png.length);
    expect(png.length).toBeLessThan(2 * 1024 * 1024);
  });
});

describe('privacy mode', () => {
  it('logs the robots read and the page fetch for a plain scrape', async () => {
    const service = new ScrapeService(testConfig({ allowPrivateAddresses: true }));
    const result = await service.scrape(`${fixtures.baseUrl}/article`, { privacyMode: true });
    const host = new URL(fixtures.baseUrl).host;
    expect(result.networkLog).toBeDefined();
    const reasons = (result.networkLog ?? []).map((entry) => entry.reason);
    expect(reasons).toContain('robots');
    expect(reasons).toContain('page');
    for (const entry of result.networkLog ?? []) {
      expect(entry.host).toBe(host);
      expect(entry.decision).toBe('allowed');
    }
  });

  it('counts browser subresources from the route interception', async (context) => {
    if (!browserReady) {
      context.skip();
      return;
    }
    const service = browserService();
    const result = await service.scrape(`${fixtures.baseUrl}/actions`, {
      actions: [{ type: 'wait', ms: 10 }],
      privacyMode: true,
    });
    const host = new URL(fixtures.baseUrl).host;
    const subresources = (result.networkLog ?? []).filter((entry) => entry.reason === 'subresource');
    expect(subresources.length).toBeGreaterThanOrEqual(1);
    expect(subresources[0]?.host).toBe(host);
    expect(subresources[0]?.count).toBeGreaterThanOrEqual(1);
  });

  it('leaves the network log out when privacy mode is off', async () => {
    const service = new ScrapeService(testConfig({ allowPrivateAddresses: true }));
    const result = await service.scrape(`${fixtures.baseUrl}/article`);
    expect(result.networkLog).toBeUndefined();
  });
});

describe('citations format', () => {
  it('annotates headings and lists the source with its snapshot', async () => {
    const service = new ScrapeService(testConfig({ allowPrivateAddresses: true }));
    const result = await service.scrape(`${fixtures.baseUrl}/article`, { format: 'citations' });
    expect(result.markdown).toContain('# Gardens of the North [1]');
    expect(result.sources).toHaveLength(1);
    expect(result.sources?.[0]?.index).toBe(1);
    expect(result.sources?.[0]?.url).toBe(`${fixtures.baseUrl}/article`);
    expect(result.sources?.[0]?.title).toContain('Gardens of the North');
    expect(typeof result.sources?.[0]?.fetchedAt).toBe('string');
  });

  it('the scrape endpoint accepts the new options', async () => {
    const app: RunningApp = await listenApp(testConfig({ allowPrivateAddresses: true }));
    try {
      const { status, json } = await postJson(app.baseUrl, '/api/scrape', {
        url: `${fixtures.baseUrl}/article`,
        privacyMode: true,
        format: 'citations',
      });
      expect(status).toBe(200);
      expect(Array.isArray(json.networkLog)).toBe(true);
      expect(Array.isArray(json.sources)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('the scrape endpoint refuses an unknown action type', async () => {
    const app: RunningApp = await listenApp(testConfig({ allowPrivateAddresses: true }));
    try {
      const { status, json } = await postJson(app.baseUrl, '/api/scrape', {
        url: `${fixtures.baseUrl}/article`,
        actions: [{ type: 'run-script', code: 'alert(1)' }],
      });
      expect(status).toBe(400);
      expect(json.error.code).toBe('INVALID_REQUEST');
    } finally {
      await app.close();
    }
  });
});
