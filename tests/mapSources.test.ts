import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  certificateTransparencyHostnames,
  MapService,
  parseFeedLinks,
} from '../src/map/siteMap.js';
import type { fetchGuarded } from '../src/net/httpClient.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

// Domain mapping sources beyond sitemap plus link walk: robots-
// declared sitemaps, common-path probing with soft-404 rejection,
// feeds, and certificate transparency.

let fixtures: FixtureServer;
let app: RunningApp;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-map-sources-')),
    }),
  );
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

type FetchFn = typeof fetchGuarded;

function stubFetch(pages: Record<string, { status?: number; body: string }>): FetchFn {
  return (async (url: string) => {
    const page = pages[url];
    if (!page) {
      return { status: 404, finalUrl: url, contentType: 'text/plain', body: 'not here' };
    }
    return {
      status: page.status ?? 200,
      finalUrl: url,
      contentType: 'text/html',
      body: page.body,
    };
  }) as FetchFn;
}

const ORIGIN = 'http://127.0.0.1:8080';

describe('map sources over the API', () => {
  it('probes common paths when asked', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/map', {
      url: `${fixtures.baseUrl}/site/`,
      sources: { sitemap: false, robots: false, walk: false, commonPaths: true },
    });
    expect(status).toBe(200);
    expect(json.urls).toContain(`${fixtures.baseUrl}/about`);
    expect(json.urls).toContain(`${fixtures.baseUrl}/pricing`);
    expect(json.fromCommonPaths).toBeGreaterThanOrEqual(2);
    expect(json.fromSitemap).toBe(0);
    expect(json.fromWalk).toBe(0);
  });

  it('reads declared feeds and their item links', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/map', {
      url: `${fixtures.baseUrl}/capture`,
      sources: { sitemap: false, robots: false, walk: true, feeds: true },
      maxDepth: 0,
    });
    expect(status).toBe(200);
    expect(json.urls).toContain(`${fixtures.baseUrl}/feed.xml`);
    expect(json.urls).toContain(`${fixtures.baseUrl}/article`);
    expect(json.urls).toContain(`${fixtures.baseUrl}/table`);
    expect(json.fromFeeds).toBeGreaterThanOrEqual(3);
  });
});

describe('map sources with a stub fetcher', () => {
  it('follows sitemaps declared in robots.txt', async () => {
    const fetchFn = stubFetch({
      [`${ORIGIN}/robots.txt`]: {
        body: `User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/declared.xml\n`,
      },
      [`${ORIGIN}/declared.xml`]: {
        body:
          `<?xml version="1.0"?><urlset>` +
          `<url><loc>${ORIGIN}/x</loc></url><url><loc>${ORIGIN}/y</loc></url></urlset>`,
      },
    });
    const service = new MapService(testConfig({ allowPrivateAddresses: true }), fetchFn);
    const outcome = await service.map(`${ORIGIN}/`, 100, {
      sources: { sitemap: false, robots: true, walk: false },
    });
    expect(outcome.urls).toEqual([`${ORIGIN}/x`, `${ORIGIN}/y`]);
    expect(outcome.fromRobots).toBe(2);
  });

  it('rejects common paths that answer with the soft-404 page', async () => {
    const notFound = `<!doctype html><html><head><title>Not found</title></head><body>${'x'.repeat(200)}</body></html>`;
    const fetchFn = stubFetch({
      [`${ORIGIN}/robots.txt`]: { body: 'User-agent: *\nAllow: /\n' },
      [`${ORIGIN}/pageglean-map-probe-not-a-page`]: { body: notFound },
      [`${ORIGIN}/about`]: { body: notFound },
      [`${ORIGIN}/pricing`]: {
        body: `<!doctype html><html><head><title>Pricing</title></head><body>${'y'.repeat(400)}</body></html>`,
      },
    });
    const service = new MapService(testConfig({ allowPrivateAddresses: true }), fetchFn);
    const outcome = await service.map(`${ORIGIN}/`, 100, {
      sources: { sitemap: false, robots: false, walk: false, commonPaths: true },
    });
    expect(outcome.urls).toContain(`${ORIGIN}/pricing`);
    expect(outcome.urls).not.toContain(`${ORIGIN}/about`);
  });

  it('lists subdomains from certificate transparency', async () => {
    const fetchFn = stubFetch({
      'https://crt.sh/?q=%25.example.com&output=json': {
        body: JSON.stringify([
          { name_value: 'example.com\nwww.example.com' },
          { name_value: '*.api.example.com' },
          { name_value: 'unrelated.other.com' },
        ]),
      },
    });
    const hosts = await certificateTransparencyHostnames(
      'example.com',
      testConfig({ allowPrivateAddresses: true }),
      fetchFn,
    );
    expect(hosts).toEqual(['api.example.com', 'example.com', 'www.example.com']);
  });

  it('does not ask crt.sh about an IP address', async () => {
    let called = false;
    const fetchFn = (async () => {
      called = true;
      throw new Error('should not be called');
    }) as unknown as FetchFn;
    const hosts = await certificateTransparencyHostnames(
      '127.0.0.1',
      testConfig({ allowPrivateAddresses: true }),
      fetchFn,
    );
    expect(hosts).toEqual([]);
    expect(called).toBe(false);
  });
});

describe('feed parsing', () => {
  it('reads RSS and Atom item links and rejects ordinary pages', () => {
    expect(
      parseFeedLinks(
        '<rss version="2.0"><channel><item><link>https://example.com/a</link></item></channel></rss>',
        'https://example.com/feed.xml',
      ),
    ).toEqual(['https://example.com/a']);
    expect(
      parseFeedLinks(
        '<feed xmlns="http://www.w3.org/2005/Atom"><entry><link href="/b"/></entry></feed>',
        'https://example.com/atom.xml',
      ),
    ).toEqual(['https://example.com/b']);
    expect(parseFeedLinks('<html><body>not a feed</body></html>', 'https://example.com/')).toBeNull();
  });
});
