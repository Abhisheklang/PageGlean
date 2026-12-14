import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  parseBingImageResults,
  parseBingNewsResults,
  parseBingResults,
  SearchService,
} from '../src/search/search.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { bingResultsHtml } from './pages.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

// Search depth: provider keys (Brave, Tavily, Exa), provider choice,
// site, date and language filters, news and images modes, snippet
// only results, favicons and operator passthrough. Provider calls go
// to a stub fetch that records exactly what would be sent, so the
// tests prove the key, the filters and the query shape per provider
// without touching a real provider.

interface ProviderCall {
  url: string;
  init: Record<string, unknown>;
}

function stubProvider(responses: Record<string, unknown>): {
  calls: ProviderCall[];
  fetchFn: (url: string, init: Record<string, unknown>) => Promise<any>;
} {
  const calls: ProviderCall[] = [];
  return {
    calls,
    fetchFn: async (url, init) => {
      calls.push({ url, init });
      const key = Object.keys(responses).find((part) => url.includes(part));
      const body = key ? responses[key] : {};
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(body),
      };
    },
  };
}

const fakeScrapeService = {
  scrape: async (url: string) => ({
    url,
    finalUrl: url,
    status: 200,
    title: 'Stub page',
    description: null,
    markdown: `Content of ${url}`,
    links: [],
    engine: 'fetch',
    quality: { score: 50, textLength: 100, linkDensity: 0, escalatedToBrowser: false },
    tokens: { rawHtml: 10, markdown: 5, savedPercent: 50 },
    fetchTimeMs: 1,
    warnings: [],
  }),
} as never;

function serviceWith(
  env: NodeJS.ProcessEnv,
  providerFetch: (url: string, init: Record<string, unknown>) => Promise<any>,
): SearchService {
  return new SearchService(
    testConfig({ searchBaseUrl: 'https://www.bing.com/search' }),
    fakeScrapeService,
    undefined,
    providerFetch as never,
    env,
  );
}

describe('Bing result parsing, extended', () => {
  it('carries snippets and favicons on web hits', () => {
    const hits = parseBingResults(bingResultsHtml('https://example.com'));
    expect(hits[0]?.snippet).toContain('Snippet text');
    expect(hits[0]?.favicon).toBe('https://example.com/favicon.ico');
  });

  it('parses news cards', () => {
    const html = `<html><body>
      <div class="news-card"><a class="title" href="https://news.example.com/story">Big Story</a>
      <div class="snippet">What happened.</div><div class="source">Example News</div>
      <span class="time">2 hours ago</span></div>
    </body></html>`;
    const hits = parseBingNewsResults(html);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      url: 'https://news.example.com/story',
      title: 'Big Story',
      snippet: 'What happened.',
      source: 'Example News',
    });
  });

  it('parses image results with image and page addresses', () => {
    const meta = JSON.stringify({
      murl: 'https://img.example.com/cat.jpg',
      purl: 'https://example.com/cats',
      t: 'A cat',
    }).replace(/"/g, '&quot;');
    const html = `<html><body><a class="iusc" m="${meta}"><img src="https://thumb.example.com/cat.jpg"></a></body></html>`;
    const hits = parseBingImageResults(html);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      url: 'https://example.com/cats',
      imageUrl: 'https://img.example.com/cat.jpg',
      thumbnailUrl: 'https://thumb.example.com/cat.jpg',
    });
  });
});

describe('provider search', () => {
  it('runs Brave with a caller key, filters and operator passthrough', async () => {
    const stub = stubProvider({
      'api.search.brave.com': {
        web: {
          results: [
            {
              url: 'https://example.com/docs',
              title: 'Docs',
              description: 'The docs snippet',
              meta_url: { favicon: 'https://example.com/fav.png' },
            },
          ],
        },
      },
    });
    const service = serviceWith({}, stub.fetchFn);
    const outcome = await service.search('intitle:guide "exact phrase"', 5, null, {
      provider: 'brave',
      apiKey: 'brave-caller-key',
      site: 'example.com',
      language: 'de',
      country: 'DE',
      freshness: 'week',
      snippetOnly: true,
    });
    expect(outcome.provider).toBe('brave');
    expect(outcome.source).toBe('Brave');
    expect(outcome.snippetOnly).toBe(true);
    expect(outcome.results).toEqual([]);
    expect(outcome.hits[0]).toMatchObject({
      url: 'https://example.com/docs',
      snippet: 'The docs snippet',
      favicon: 'https://example.com/fav.png',
    });
    const call = stub.calls[0] as ProviderCall;
    const sent = new URL(call.url);
    expect(sent.searchParams.get('q')).toContain('intitle:guide "exact phrase" site:example.com');
    expect(sent.searchParams.get('search_lang')).toBe('de');
    expect(sent.searchParams.get('country')).toBe('DE');
    expect(sent.searchParams.get('freshness')).toBe('pw');
    expect((call.init.headers as Record<string, string>)['x-subscription-token']).toBe(
      'brave-caller-key',
    );
  });

  it('runs Tavily news with domain and date filters from the operator key', async () => {
    const stub = stubProvider({
      'api.tavily.com': {
        results: [
          {
            url: 'https://news.example.com/a',
            title: 'A',
            content: 'Snippet',
            published_date: '2026-12-01',
            favicon: 'https://news.example.com/f.ico',
          },
        ],
      },
    });
    const service = serviceWith({ PAGEGLEAN_TAVILY_API_KEY: 'operator-key' }, stub.fetchFn);
    const outcome = await service.search('release', 3, null, {
      provider: 'tavily',
      mode: 'news',
      site: 'news.example.com',
      excludeSites: ['spam.example.com'],
      dateFrom: '2026-11-01',
      dateTo: '2026-12-01',
    });
    expect(outcome.hits[0]?.publishedAt).toBe('2026-12-01');
    expect(outcome.results).toHaveLength(1);
    const payload = JSON.parse((stub.calls[0] as ProviderCall).init.body as string);
    expect(payload).toMatchObject({
      topic: 'news',
      include_domains: ['news.example.com'],
      exclude_domains: ['spam.example.com'],
      start_date: '2026-11-01',
      end_date: '2026-12-01',
    });
    expect(
      ((stub.calls[0] as ProviderCall).init.headers as Record<string, string>).authorization,
    ).toBe('Bearer operator-key');
  });

  it('runs Exa with highlights and a derived favicon, and refuses Exa images plainly', async () => {
    const stub = stubProvider({
      'api.exa.ai': {
        results: [
          {
            url: 'https://example.org/paper',
            title: 'Paper',
            highlights: ['First highlight.'],
            publishedDate: '2026-10-02T00:00:00.000Z',
          },
        ],
      },
    });
    const service = serviceWith({}, stub.fetchFn);
    const outcome = await service.search('paper', 5, null, {
      provider: 'exa',
      apiKey: 'exa-key',
      snippetOnly: true,
    });
    expect(outcome.hits[0]).toMatchObject({
      snippet: 'First highlight.',
      favicon: 'https://example.org/favicon.ico',
    });
    await expect(
      service.search('cats', 5, null, { provider: 'exa', apiKey: 'exa-key', mode: 'images' }),
    ).rejects.toMatchObject({ code: 'SEARCH_MODE_UNSUPPORTED' });
  });

  it('answers a named provider with no key as not configured, never a silent fallback', async () => {
    const stub = stubProvider({});
    const service = serviceWith({}, stub.fetchFn);
    await expect(service.search('x', 5, null, { provider: 'brave' })).rejects.toMatchObject({
      code: 'SEARCH_PROVIDER_NOT_CONFIGURED',
      httpStatus: 501,
    });
    expect(stub.calls).toHaveLength(0);
  });

  it('auto picks the first operator-configured provider', async () => {
    const stub = stubProvider({
      'api.tavily.com': { results: [{ url: 'https://example.com/', title: 'T', content: 'c' }] },
    });
    const service = serviceWith({ PAGEGLEAN_TAVILY_API_KEY: 'k' }, stub.fetchFn);
    const outcome = await service.search('x', 5, null, { snippetOnly: true });
    expect(outcome.provider).toBe('tavily');
  });

  it('runs Brave images and does not scrape image files', async () => {
    const stub = stubProvider({
      'images/search': {
        results: [
          {
            url: 'https://example.com/cats',
            title: 'Cat',
            properties: { url: 'https://img.example.com/cat.jpg' },
            thumbnail: { src: 'https://thumb.example.com/cat.jpg' },
          },
        ],
      },
    });
    const service = serviceWith({}, stub.fetchFn);
    const outcome = await service.search('cat', 5, null, {
      provider: 'brave',
      apiKey: 'k',
      mode: 'images',
    });
    expect(outcome.mode).toBe('images');
    expect(outcome.hits[0]?.imageUrl).toBe('https://img.example.com/cat.jpg');
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]?.url).toBe('https://example.com/cats');
  });
});

describe('the search endpoint with the new options', () => {
  let fixtures: FixtureServer;
  let app: RunningApp;

  beforeAll(async () => {
    fixtures = await startFixtureServer();
    app = await listenApp(
      testConfig({
        allowPrivateAddresses: true,
        rateLimitMax: 100_000,
        dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-search-providers-')),
        searchBaseUrl: `${fixtures.baseUrl}/bing-search`,
      }),
    );
  });

  afterAll(async () => {
    await app.close();
    await fixtures.close();
  });

  it('returns snippet-only hits with favicons and no scraped results', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/search', {
      query: 'fixture gardens',
      limit: 20,
      snippetOnly: true,
    });
    expect(status).toBe(200);
    expect(json.snippetOnly).toBe(true);
    expect(json.results).toEqual([]);
    expect(json.hits).toHaveLength(2);
    expect(json.hits[0].snippet).toContain('Snippet');
    expect(json.hits[0].favicon).toContain('/favicon.ico');
  });

  it('validates filters and the full-content limit', async () => {
    const badSite = await postJson(app.baseUrl, '/api/search', {
      query: 'x',
      site: 'https://example.com/path',
    });
    expect(badSite.status).toBe(400);
    const tooMany = await postJson(app.baseUrl, '/api/search', { query: 'x', limit: 20 });
    expect(tooMany.status).toBe(400);
    const badDates = await postJson(app.baseUrl, '/api/search', {
      query: 'x',
      dateFrom: '2026-12-01',
      dateTo: '2026-01-01',
    });
    expect(badDates.status).toBe(400);
  });

  it('answers a named provider with no key plainly through the API', async () => {
    const saved = process.env.PAGEGLEAN_BRAVE_API_KEY;
    delete process.env.PAGEGLEAN_BRAVE_API_KEY;
    try {
      const { status, json } = await postJson(app.baseUrl, '/api/search', {
        query: 'x',
        provider: 'brave',
      });
      expect(status).toBe(501);
      expect(json.error.code).toBe('SEARCH_PROVIDER_NOT_CONFIGURED');
    } finally {
      if (saved !== undefined) process.env.PAGEGLEAN_BRAVE_API_KEY = saved;
    }
  });
});
