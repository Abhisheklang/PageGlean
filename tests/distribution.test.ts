import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MetricsRegistry, routeLabel } from '../src/distribution/metrics.js';
import { prefixMarkdown, targetFromPrefixPath } from '../src/distribution/prefix.js';
import { SCRAPE_PRESETS, scrapePreset } from '../src/distribution/presets.js';
import { summarizeUsage } from '../src/distribution/usage.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, testConfig, type RunningApp } from './helpers.js';

// The distribution surface: Prometheus metrics, the prefix reading
// route, the named presets and token accounting.

describe('metrics registry', () => {
  it('folds identifiers out of route labels', () => {
    expect(routeLabel('/api/scrape')).toBe('/api/scrape');
    expect(routeLabel('/api/crawl/abc-123/results')).toBe('/api/crawl/{id}/results');
    expect(routeLabel('/api/snapshots/xyz')).toBe('/api/snapshots/{id}');
    expect(routeLabel('/read/https://example.com/a')).toBe('/read/{id}');
    expect(routeLabel('/whatever/else')).toBe('other');
  });

  it('renders counters without caller data', () => {
    const registry = new MetricsRegistry();
    registry.record('POST', '/api/scrape', 200, 12);
    registry.record('POST', '/api/scrape', 429, 3);
    const text = registry.render({ jobsStored: 2, jobsRunning: 1, jobsQueued: 0 });
    expect(text).toContain('pageglean_up 1');
    expect(text).toContain(
      'pageglean_http_requests_total{method="POST",route="/api/scrape",status_class="2xx"} 1',
    );
    expect(text).toContain('status_class="4xx"} 1');
    expect(text).toContain('pageglean_jobs_running 1');
  });
});

describe('prefix target parsing', () => {
  it('reads a written-out address and keeps its query', () => {
    expect(targetFromPrefixPath('/read/https://example.com/a', 'x=1')).toBe(
      'https://example.com/a?x=1',
    );
  });

  it('reads a percent-encoded address', () => {
    expect(
      targetFromPrefixPath(`/read/${encodeURIComponent('https://example.com/a?x=1')}`, ''),
    ).toBe('https://example.com/a?x=1');
  });

  it('refuses non-http targets and empty paths', () => {
    expect(targetFromPrefixPath('/read/file:///etc/passwd', '')).toBeNull();
    expect(targetFromPrefixPath('/read/', '')).toBeNull();
    expect(targetFromPrefixPath('/other/https://example.com/', '')).toBeNull();
  });

  it('writes front matter before the markdown', () => {
    const text = prefixMarkdown({
      title: 'Hi',
      finalUrl: 'https://example.com/',
      markdown: '# Hi',
      tokens: { markdown: 3 },
    });
    expect(text.startsWith('---\ntitle: "Hi"\nsource: https://example.com/\n')).toBe(true);
    expect(text.endsWith('# Hi\n')).toBe(true);
  });
});

describe('presets and usage', () => {
  it('names the four presets', () => {
    expect(SCRAPE_PRESETS.map((preset) => preset.name)).toEqual([
      'reader',
      'index',
      'research',
      'agent',
    ]);
    expect(scrapePreset('agent')?.fills).toContain('4000');
    expect(scrapePreset('nope')).toBeNull();
  });

  it('adds token numbers up and prices only on request', () => {
    const plain = summarizeUsage([
      { tokens: { rawHtml: 100, markdown: 25 } },
      { tokensSpent: 75, providerUsage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } },
    ]);
    expect(plain.markdownTokens).toBe(100);
    expect(plain.rawHtmlTokens).toBe(100);
    expect(plain.providerTotalTokens).toBe(15);
    expect(plain.estimatedCost).toBeUndefined();
    const priced = summarizeUsage({ tokens: { rawHtml: 0, markdown: 1000 } }, 2);
    expect(priced.estimatedCost).toBe(2);
  });
});

let fixtures: FixtureServer;
let app: RunningApp;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-distribution-')),
    }),
  );
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('the live distribution routes', () => {
  it('serves Prometheus text at /metrics', async () => {
    await fetch(`${app.baseUrl}/health`);
    const response = await fetch(`${app.baseUrl}/metrics`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/plain');
    const text = await response.text();
    expect(text).toContain('pageglean_up 1');
    expect(text).toContain('pageglean_http_requests_total');
    expect(text).toContain('pageglean_jobs_stored');
  });

  it('reads a page as markdown through /read/', async () => {
    const response = await fetch(`${app.baseUrl}/read/${fixtures.baseUrl}/article`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/markdown');
    const text = await response.text();
    expect(text).toContain('source:');
    expect(text).toContain('Gardens of the North');
  });

  it('refuses a prefix target that is not an http address', async () => {
    const response = await fetch(`${app.baseUrl}/read/file:///etc/passwd`);
    expect(response.status).toBe(400);
    const data: any = await response.json();
    expect(data.error.code).toBe('INVALID_URL');
  });
});
