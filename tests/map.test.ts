import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseSitemap } from '../src/map/siteMap.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

let fixtures: FixtureServer;
let app: RunningApp;
let strictApp: RunningApp;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-map-')),
    }),
  );
  strictApp = await listenApp(
    testConfig({
      allowPrivateAddresses: false,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-map-strict-')),
    }),
  );
});

afterAll(async () => {
  await app.close();
  await strictApp.close();
  await fixtures.close();
});

const site = (path: string) => `${fixtures.baseUrl}${path}`;

describe('site mapping', () => {
  it('combines the sitemap and the link walk, deduplicated, robots respected', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/map', { url: site('/site/') });
    expect(status).toBe(200);
    expect(json.count).toBe(json.urls.length);
    // Sitemap: home, A, B, deep (blocked is filtered by robots).
    // Walk adds the deepest page and the missing page, which the home
    // page links to; a map lists the URLs a site points at, broken ones
    // included, because finding them is part of the point.
    expect(json.urls).toEqual(
      expect.arrayContaining([
        site('/site/'),
        site('/site/a'),
        site('/site/b'),
        site('/site/deep'),
        site('/site/deep/deeper'),
        site('/site/missing'),
      ]),
    );
    expect(json.urls).not.toContain(site('/site/blocked'));
    expect(new Set(json.urls).size).toBe(json.urls.length);
    expect(json.fromSitemap).toBe(4);
    expect(json.fromWalk).toBe(2);
    expect(json.count).toBe(6);
  });

  it('honours the limit and reports truncation', async () => {
    const { json } = await postJson(app.baseUrl, '/api/map', {
      url: site('/site/'),
      limit: 3,
    });
    expect(json.count).toBe(3);
    expect(json.truncated).toBe(true);
  });

  it('refuses a private address seed like a scrape does', async () => {
    const { status, json } = await postJson(strictApp.baseUrl, '/api/map', {
      url: site('/site/'),
    });
    expect(status).toBe(400);
    expect(json.error.code).toBe('BLOCKED_ADDRESS');
  });

  it('rejects an unknown field', async () => {
    const { status } = await postJson(app.baseUrl, '/api/map', {
      url: site('/site/'),
      depth: 3,
    });
    expect(status).toBe(400);
  });
});

describe('sitemap parsing', () => {
  it('reads a urlset and a sitemap index', () => {
    const urlset = parseSitemap(
      '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/a</loc></url><url><loc>https://example.com/b</loc></url></urlset>',
    );
    expect(urlset.isIndex).toBe(false);
    expect(urlset.locs).toEqual(['https://example.com/a', 'https://example.com/b']);
    const index = parseSitemap(
      '<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://example.com/s1.xml</loc></sitemap></sitemapindex>',
    );
    expect(index.isIndex).toBe(true);
    expect(index.locs).toEqual(['https://example.com/s1.xml']);
  });
});
