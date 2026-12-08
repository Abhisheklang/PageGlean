import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPickPreview } from '../src/pick/preview.js';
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

// The page-pick preview: the server fetches a page through the
// guarded pipeline and returns an inert rendering (scripts, handlers
// and subresource loads removed) for the playground to click on. The
// sanitizer is unit-tested directly; the endpoint is tested against
// the fixture server, including the guard's refusal. The recipe
// actions test at the end proves the other half of the recorded
// actions feature: a recipe's saved actions run before an extraction
// reads the page.

let fixtures: FixtureServer;
let app: RunningApp;
let guardedApp: RunningApp;
let browserReady = false;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-pick-')),
      rendererPython: RENDERER_PYTHON,
    }),
  );
  guardedApp = await listenApp(
    testConfig({
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-pick-guarded-')),
    }),
  );
  browserReady = await rendererAvailable();
});

afterAll(async () => {
  await app.close();
  await guardedApp.close();
  await fixtures.close();
});

describe('buildPickPreview', () => {
  const html = `<!doctype html>
<html><head>
<title>Sample</title>
<script src="https://tracker.example/x.js"></script>
<script>window.secret = 1;</script>
<style>body { background: url(https://img.example/bg.png); }</style>
<link rel="stylesheet" href="https://cdn.example/site.css">
</head>
<body>
<main>
  <p onclick="steal()">Price: <span id="price">42</span></p>
  <img src="https://img.example/boots.png" alt="Boots">
  <form action="https://evil.example/collect" method="post"><input type="text" name="card"></form>
  <a href="javascript:steal()">Run</a>
  <a href="https://example.com/other">Other page</a>
  <p style="background-image: url(https://img.example/x.png); color: red">Styled</p>
  <iframe src="https://evil.example/frame"></iframe>
</main>
</body></html>`;

  const preview = buildPickPreview(html, 'https://shop.example/product');

  it('removes scripts, styles, stylesheet links and iframes', () => {
    expect(preview).not.toContain('<script');
    expect(preview).not.toContain('window.secret');
    expect(preview).not.toContain('<style');
    expect(preview).not.toContain('site.css');
    expect(preview).not.toContain('<iframe');
    expect(preview).not.toContain('tracker.example');
  });

  it('removes event handlers and form actions', () => {
    expect(preview).not.toContain('onclick');
    expect(preview).not.toContain('evil.example/collect');
  });

  it('stops subresources loading while keeping the address for display', () => {
    expect(preview).not.toContain('<img src');
    expect(preview).toContain('data-pg-src="https://img.example/boots.png"');
    expect(preview).not.toContain('url(https://img.example/x.png)');
  });

  it('neutralises script-scheme links and keeps ordinary ones', () => {
    expect(preview).not.toContain('javascript:');
    expect(preview).toContain('href="https://example.com/other"');
  });

  it('keeps the page structure and text pickable', () => {
    expect(preview).toContain('<span id="price">42</span>');
    expect(preview).toContain('data-pageglean-pick="1"');
  });
});

describe('POST /api/pick/preview', () => {
  it('returns the pickable rendering of the fixture product page', async () => {
    const result = await postJson(app.baseUrl, '/api/pick/preview', {
      url: `${fixtures.baseUrl}/pick-product`,
    });
    expect(result.status).toBe(200);
    expect(result.json.finalUrl).toBe(`${fixtures.baseUrl}/pick-product`);
    expect(result.json.html).toContain('<span id="price">129.95</span>');
    expect(result.json.html).toContain('data-pageglean-pick="1"');
    expect(result.json.snapshotId).toBeTruthy();
  });

  it('strips the JSON-LD script out of the extraction fixture page', async () => {
    const result = await postJson(app.baseUrl, '/api/pick/preview', {
      url: `${fixtures.baseUrl}/product`,
    });
    expect(result.status).toBe(200);
    expect(result.json.html).not.toContain('<script');
    expect(result.json.html).not.toContain('application/ld+json');
    expect(result.json.html).toContain('Trail Boots');
  });

  it('goes through the address guard like any scrape', async () => {
    const result = await postJson(guardedApp.baseUrl, '/api/pick/preview', {
      url: `${fixtures.baseUrl}/pick-product`,
    });
    expect(result.status).toBe(400);
    expect(result.json.error.code).toBe('BLOCKED_ADDRESS');
  });

  it('refuses a media address through the scrape pipeline rules', async () => {
    const result = await postJson(app.baseUrl, '/api/pick/preview', {
      url: `${fixtures.baseUrl}/media.wav`,
    });
    expect(result.status).toBe(400);
    expect(result.json.error.code).toBe('TRANSCRIPTION_NOT_CONFIGURED');
  });
});

describe('recipe browser actions', () => {
  const schema = { type: 'object', fields: { code: { type: 'string' } } };

  it('runs the actions saved with a recipe before the extraction reads the page', async (context) => {
    if (!browserReady) {
      context.skip();
      return;
    }
    const saved = await postJson(app.baseUrl, '/api/recipes', {
      url: `${fixtures.baseUrl}/actions`,
      fields: { code: '#secret' },
      actions: [{ type: 'click', selector: '#reveal-btn' }],
    });
    expect(saved.status).toBe(201);
    expect(saved.json.recipe.actions).toEqual([{ type: 'click', selector: '#reveal-btn' }]);

    const extracted = await postJson(app.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/actions`,
      schema,
    });
    expect(extracted.status).toBe(200);
    expect(extracted.json.data.code).toContain('FJORD-7');
    expect(extracted.json.fieldSources.code).toBe('recipe');
    expect((extracted.json.warnings as string[]).join(' ')).toContain('browser action');

    // The control: the same recipe without actions reads the page as
    // it loads, where the code is not there yet, and finds nothing.
    const replaced = await postJson(app.baseUrl, '/api/recipes', {
      url: `${fixtures.baseUrl}/actions`,
      fields: { code: '#secret' },
      actions: [],
    });
    expect(replaced.status).toBe(201);
    expect(replaced.json.recipe.actions).toBeUndefined();
    const plain = await postJson(app.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/actions`,
      schema,
    });
    expect(plain.status).toBe(200);
    expect(plain.json.missing).toContain('code');
  });
});
