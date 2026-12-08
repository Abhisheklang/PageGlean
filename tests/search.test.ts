import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseBingResults, unwrapBingUrl } from '../src/search/search.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { bingResultsHtml } from './pages.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

let fixtures: FixtureServer;
let app: RunningApp;
let deadApp: RunningApp;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-search-')),
      searchBaseUrl: `${fixtures.baseUrl}/bing-search`,
    }),
  );
  deadApp = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-search-dead-')),
      searchBaseUrl: `${fixtures.baseUrl}/no-such-search-page`,
    }),
  );
});

afterAll(async () => {
  await app.close();
  await deadApp.close();
  await fixtures.close();
});

describe('Bing result parsing', () => {
  it('unwraps redirect links to their destinations', () => {
    const hits = parseBingResults(bingResultsHtml('http://fixture.local'));
    expect(hits).toHaveLength(2);
    expect(hits[0]?.url).toBe('http://fixture.local/article');
    expect(hits[0]?.title).toContain('Gardens of the North');
    expect(hits[1]?.url).toBe('http://fixture.local/table');
  });

  it('passes direct links through and refuses junk', () => {
    expect(unwrapBingUrl('https://example.com/plain')).toBe('https://example.com/plain');
    expect(unwrapBingUrl('https://www.bing.com/ck/a?u=a1!!!not-base64!!!')).toBeNull();
    expect(unwrapBingUrl('javascript:alert(1)')).toBeNull();
  });

  it('finds nothing in a page without results', () => {
    expect(parseBingResults('<html><body>no results here</body></html>')).toEqual([]);
  });
});

describe('the search endpoint', () => {
  it('returns full scraped content for the hits, not snippets', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/search', {
      query: 'fixture gardens',
      limit: 5,
    });
    expect(status).toBe(200);
    expect(json.source).toBe('Bing');
    expect(json.results).toHaveLength(2);
    expect(json.results[0].markdown).toContain('Gardens of the North');
    expect(json.results[0].url).toBe(`${fixtures.baseUrl}/article`);
    expect(json.results[1].markdown).toContain('Planets Compared');
    expect(json.failures).toEqual([]);
  });

  it('honours the result limit', async () => {
    const { json } = await postJson(app.baseUrl, '/api/search', {
      query: 'fixture gardens',
      limit: 1,
    });
    expect(json.results).toHaveLength(1);
  });

  it('fails plainly when the search source returns no results', async () => {
    const { status, json } = await postJson(deadApp.baseUrl, '/api/search', {
      query: 'anything',
    });
    expect(status).toBe(502);
    expect(json.error.code).toBe('SEARCH_UNAVAILABLE');
  });

  it('validates the body', async () => {
    const missing = await postJson(app.baseUrl, '/api/search', {});
    expect(missing.status).toBe(400);
    const tooMany = await postJson(app.baseUrl, '/api/search', { query: 'x', limit: 11 });
    expect(tooMany.status).toBe(400);
  });
});
