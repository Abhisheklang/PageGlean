import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';
import { BrowserProfileStore } from '../src/render/profiles.js';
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

// Browser depth: full-page screenshot, PDF, MHTML, console and
// network capture, guarded downloads, persistent profiles encrypted
// at rest with a privacy log, and engine choice with an honest error
// when the browser is not installed.

describe('browser configuration', () => {
  it('defaults to chromium with no CDP endpoint', () => {
    const config = loadConfig({});
    expect(config.browserEngine).toBe('chromium');
    expect(config.browserCdpEndpoint).toBeNull();
    expect(config.crawlMaxPages).toBe(1000);
    expect(config.jobsPersist).toBe(true);
  });

  it('rejects an unknown engine and a bad CDP endpoint naming the variable', () => {
    expect(() => loadConfig({ PAGEGLEAN_BROWSER_ENGINE: 'safari' })).toThrowError(
      /PAGEGLEAN_BROWSER_ENGINE/,
    );
    expect(() => loadConfig({ PAGEGLEAN_BROWSER_CDP_ENDPOINT: 'ftp://x' })).toThrowError(
      ConfigError,
    );
    expect(
      loadConfig({ PAGEGLEAN_BROWSER_CDP_ENDPOINT: 'http://127.0.0.1:9222' })
        .browserCdpEndpoint,
    ).toBe('http://127.0.0.1:9222');
    expect(loadConfig({ PAGEGLEAN_BROWSER_ENGINE: 'firefox' }).browserEngine).toBe('firefox');
  });
});

describe('browser profile store', () => {
  it('encrypts state at rest and scopes profiles to their owner', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'pageglean-profiles-'));
    const store = new BrowserProfileStore(testConfig({ dataDir }));
    const profile = await store.create('shop-login', 'chromium', 'key-a');
    await store.recordUse(
      profile.id,
      'key-a',
      { cookies: [{ name: 'session', value: 'secret-cookie-value' }], origins: [] },
      {
        at: new Date().toISOString(),
        host: 'example.com',
        engine: 'chromium',
        requests: 3,
        blockedRequests: 1,
        downloads: 0,
      },
    );
    const raw = readFileSync(path.join(dataDir, 'browser-profiles.json'), 'utf8');
    expect(raw).not.toContain('secret-cookie-value');
    const state = (await store.readState(profile.id, 'key-a')) as any;
    expect(state.cookies[0].value).toBe('secret-cookie-value');
    expect(await store.get(profile.id, 'key-b')).toBeNull();
    expect(await store.readState(profile.id, 'key-b')).toBeNull();
    const loaded = await store.get(profile.id, 'key-a');
    expect(loaded?.hasState).toBe(true);
    expect(loaded?.privacyLog).toHaveLength(1);
    expect(loaded?.privacyLog[0]?.host).toBe('example.com');
  });

  it('refuses a duplicate profile name for the same owner', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'pageglean-profiles-dupe-'));
    const store = new BrowserProfileStore(testConfig({ dataDir }));
    await store.create('main', 'chromium', null);
    await expect(store.create('main', 'chromium', null)).rejects.toThrowError(/already exists/);
    await expect(store.create('main', 'chromium', 'other-key')).resolves.toBeDefined();
  });
});

let fixtures: FixtureServer;
let app: RunningApp;
let browserReady = false;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  browserReady = await rendererAvailable();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      browserLimitMax: 100_000,
      rendererPython: RENDERER_PYTHON,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-browser-depth-')),
    }),
  );
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('browser capture', () => {
  it('captures full page, PDF, MHTML, console and network', async (context) => {
    if (!browserReady) {
      context.skip();
      return;
    }
    const { status, json } = await postJson(app.baseUrl, '/api/browser/capture', {
      url: `${fixtures.baseUrl}/capture`,
      includeScreenshot: true,
      fullPageScreenshot: true,
      capturePdf: true,
      captureMhtml: true,
      captureConsole: true,
      captureNetwork: true,
    });
    expect(status).toBe(200);
    expect(json.engine).toBe('chromium');
    const viewport = Buffer.from(json.screenshot, 'base64');
    const fullPage = Buffer.from(json.fullPageScreenshot, 'base64');
    expect(fullPage.readUInt32BE(20)).toBeGreaterThan(viewport.readUInt32BE(20));
    expect(Buffer.from(json.pdf, 'base64').subarray(0, 4).toString()).toBe('%PDF');
    expect(json.pdfBytes).toBeGreaterThan(0);
    expect(Buffer.from(json.mhtml, 'base64').toString('utf8')).toContain('Capture fixture');
    const consoleTexts = json.consoleMessages.map((entry: any) => entry.text);
    expect(consoleTexts).toContain('capture fixture ready');
    expect(consoleTexts).toContain('capture fixture warning');
    const document = json.requests.find((entry: any) => entry.resourceType === 'document');
    expect(document.method).toBe('GET');
    expect(document.status).toBe(200);
    expect(document.decision).toBe('allowed');
  });

  it('keeps an allowed download and refuses executable and oversize ones', async (context) => {
    if (!browserReady) {
      context.skip();
      return;
    }
    const kept = await postJson(app.baseUrl, '/api/browser/capture', {
      url: `${fixtures.baseUrl}/capture`,
      actions: [{ type: 'click', selector: '#dl-report' }],
      captureDownloads: {},
    });
    expect(kept.status).toBe(200);
    expect(kept.json.downloads).toHaveLength(1);
    expect(kept.json.downloads[0].filename).toBe('report.txt');
    expect(Buffer.from(kept.json.downloads[0].data, 'base64').toString()).toContain(
      'Fixture report',
    );

    const executable = await postJson(app.baseUrl, '/api/browser/capture', {
      url: `${fixtures.baseUrl}/capture`,
      actions: [{ type: 'click', selector: '#dl-exe' }],
      captureDownloads: { allowedTypes: ['exe'] },
    });
    expect(executable.json.downloads[0].filename).toBe('evil.exe');
    expect(executable.json.downloads[0].data).toBeUndefined();
    expect(executable.json.downloads[0].refusedReason).toContain('not returned');

    const oversize = await postJson(app.baseUrl, '/api/browser/capture', {
      url: `${fixtures.baseUrl}/capture`,
      actions: [{ type: 'click', selector: '#dl-big' }],
      captureDownloads: { maxBytes: 1000 },
    });
    expect(oversize.json.downloads[0].data).toBeUndefined();
    expect(oversize.json.downloads[0].refusedReason).toContain('over the 1000 byte');
  });

  it('persists profile state between captures and logs the use', async (context) => {
    if (!browserReady) {
      context.skip();
      return;
    }
    const created = await postJson(app.baseUrl, '/api/browser/profiles', {
      name: 'capture-profile',
    });
    expect(created.status).toBe(201);
    expect(created.json.encryption).toBe('generated-key-file');
    const profileId = created.json.id;

    const first = await postJson(app.baseUrl, '/api/browser/capture', {
      url: `${fixtures.baseUrl}/capture`,
      profileId,
      includeHtml: true,
    });
    expect(first.status).toBe(200);
    expect(first.json.html).toContain('profile:new');

    const second = await postJson(app.baseUrl, '/api/browser/capture', {
      url: `${fixtures.baseUrl}/capture`,
      profileId,
      includeHtml: true,
    });
    expect(second.json.html).toContain('profile:returning');

    const profile: any = await (
      await fetch(`${app.baseUrl}/api/browser/profiles/${profileId}`)
    ).json();
    expect(profile.hasState).toBe(true);
    expect(profile.privacyLog).toHaveLength(2);
    expect(profile.privacyLog[0].host).toBe('127.0.0.1');
    expect(JSON.stringify(profile)).not.toContain('fixture-session');

    const deleted = await fetch(`${app.baseUrl}/api/browser/profiles/${profileId}`, {
      method: 'DELETE',
    });
    expect(deleted.status).toBe(200);
    const gone = await fetch(`${app.baseUrl}/api/browser/profiles/${profileId}`);
    expect(gone.status).toBe(404);
  });

  it('answers honestly when the chosen engine is not installed', async (context) => {
    if (!browserReady) {
      context.skip();
      return;
    }
    const { status, json } = await postJson(app.baseUrl, '/api/browser/capture', {
      url: `${fixtures.baseUrl}/capture`,
      engine: 'firefox',
      capturePdf: true,
    });
    if (status === 200) {
      // Firefox is installed here: the render works and the PDF
      // capture is refused with a warning instead of a failure.
      expect(json.engine).toBe('firefox');
      expect(json.pdf).toBeUndefined();
      expect(json.warnings.join(' ')).toContain('PDF');
    } else {
      expect(status).toBe(502);
      expect(json.error.message).toContain('firefox');
      expect(json.error.message).toContain('playwright install firefox');
    }
  });

  it('rejects unknown capture fields', async () => {
    const { status } = await postJson(app.baseUrl, '/api/browser/capture', {
      url: `${fixtures.baseUrl}/capture`,
      cdpEndpoint: 'http://127.0.0.1:9222',
    });
    expect(status).toBe(400);
  });
});
