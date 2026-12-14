import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JobStore } from '../src/jobs/store.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import {
  jobResults,
  listenApp,
  postJson,
  testConfig,
  waitForJob,
  type RunningApp,
} from './helpers.js';

let external: FixtureServer;
let fixtures: FixtureServer;
let app: RunningApp;

beforeAll(async () => {
  external = await startFixtureServer();
  fixtures = await startFixtureServer({ externalBaseUrl: external.baseUrl });
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-jobs-')),
    }),
  );
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
  await external.close();
});

const site = (path: string) => `${fixtures.baseUrl}${path}`;

describe('crawl jobs', () => {
  it('crawls the fixture site and lists failures honestly', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/crawl', { url: site('/site/') });
    expect(status).toBe(202);
    const summary = await waitForJob(app.baseUrl, 'crawl', json.id);
    expect(summary.status).toBe('done');
    expect(summary.progress.succeeded).toBe(5);
    expect(summary.progress.failed).toBe(2);

    const results = await jobResults(app.baseUrl, 'crawl', json.id);
    const pageUrls = results.pages.map((page: any) => page.url).sort();
    expect(pageUrls).toEqual(
      [site('/site/'), site('/site/a'), site('/site/b'), site('/site/deep'), site('/site/deep/deeper')].sort(),
    );
    const failures = new Map<string, any>(results.failures.map((f: any) => [f.url, f]));
    expect(failures.get(site('/site/missing'))?.code).toBe('HTTP_ERROR');
    expect(failures.get(site('/site/missing'))?.status).toBe(404);
    expect(failures.get(site('/site/blocked'))?.code).toBe('ROBOTS_DISALLOWED');
    const home = results.pages.find((page: any) => page.url === site('/site/'));
    expect(home.markdown).toContain('Fixture Site Home');
  });

  it('respects the depth limit', async () => {
    const { json } = await postJson(app.baseUrl, '/api/crawl', {
      url: site('/site/'),
      maxDepth: 0,
    });
    const summary = await waitForJob(app.baseUrl, 'crawl', json.id);
    expect(summary.progress.succeeded).toBe(1);
    expect(summary.progress.failed).toBe(0);
    const results = await jobResults(app.baseUrl, 'crawl', json.id);
    expect(results.pages.map((page: any) => page.url)).toEqual([site('/site/')]);
  });

  it('stops at the page limit and says so', async () => {
    const { json } = await postJson(app.baseUrl, '/api/crawl', {
      url: site('/site/'),
      maxPages: 2,
    });
    const summary = await waitForJob(app.baseUrl, 'crawl', json.id);
    expect(summary.progress.completed).toBe(2);
    expect(summary.note).toContain('page limit of 2');
  });

  it('applies include and exclude patterns to discovered URLs', async () => {
    const included = await postJson(app.baseUrl, '/api/crawl', {
      url: site('/site/'),
      includePatterns: ['*/site/a'],
    });
    const includedSummary = await waitForJob(app.baseUrl, 'crawl', included.json.id);
    expect(includedSummary.progress.succeeded).toBe(2);
    const includedResults = await jobResults(app.baseUrl, 'crawl', included.json.id);
    expect(includedResults.pages.map((page: any) => page.url).sort()).toEqual(
      [site('/site/'), site('/site/a')].sort(),
    );

    const excluded = await postJson(app.baseUrl, '/api/crawl', {
      url: site('/site/'),
      excludePatterns: ['*/site/b', '*/site/deep*'],
    });
    await waitForJob(app.baseUrl, 'crawl', excluded.json.id);
    const excludedResults = await jobResults(app.baseUrl, 'crawl', excluded.json.id);
    const urls = excludedResults.pages.map((page: any) => page.url);
    expect(urls).not.toContain(site('/site/b'));
    expect(urls).not.toContain(site('/site/deep'));
    expect(urls).toContain(site('/site/a'));
  });

  it('follows external links only when allowed', async () => {
    const closed = await postJson(app.baseUrl, '/api/crawl', { url: site('/site/') });
    await waitForJob(app.baseUrl, 'crawl', closed.json.id);
    const closedResults = await jobResults(app.baseUrl, 'crawl', closed.json.id);
    expect(
      closedResults.pages.some((page: any) => page.url.startsWith(external.baseUrl)),
    ).toBe(false);

    const open = await postJson(app.baseUrl, '/api/crawl', {
      url: site('/site/'),
      allowExternalLinks: true,
    });
    await waitForJob(app.baseUrl, 'crawl', open.json.id);
    const openResults = await jobResults(app.baseUrl, 'crawl', open.json.id);
    expect(openResults.pages.map((page: any) => page.url)).toContain(
      `${external.baseUrl}/article`,
    );
  });

  it('rejects bad crawl bodies', async () => {
    const tooMany = await postJson(app.baseUrl, '/api/crawl', {
      url: site('/site/'),
      maxPages: 1001,
    });
    expect(tooMany.status).toBe(400);
    expect(tooMany.json.error.message).toContain('1000');
    const extra = await postJson(app.baseUrl, '/api/crawl', {
      url: site('/site/'),
      allowPrivate: true,
    });
    expect(extra.status).toBe(400);
    expect(extra.json.error.code).toBe('INVALID_REQUEST');
  });
});

describe('batch jobs', () => {
  it('scrapes a list of URLs as one job with per-URL failures', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/batch', {
      urls: [site('/article'), site('/table'), site('/nope'), site('/site/blocked')],
    });
    expect(status).toBe(202);
    const summary = await waitForJob(app.baseUrl, 'batch', json.id);
    expect(summary.status).toBe('done');
    expect(summary.progress).toMatchObject({ discovered: 4, succeeded: 2, failed: 2 });
    const results = await jobResults(app.baseUrl, 'batch', json.id);
    const byUrl = new Map<string, any>(results.failures.map((f: any) => [f.url, f]));
    expect(byUrl.get(site('/nope'))?.code).toBe('HTTP_ERROR');
    expect(byUrl.get(site('/site/blocked'))?.code).toBe('ROBOTS_DISALLOWED');
    const article = results.pages.find((page: any) => page.url === site('/article'));
    expect(article.markdown).toContain('Gardens of the North');
  });

  it('rejects an empty list and an over-long list', async () => {
    const empty = await postJson(app.baseUrl, '/api/batch', { urls: [] });
    expect(empty.status).toBe(400);
    const long = await postJson(app.baseUrl, '/api/batch', {
      urls: Array.from({ length: 501 }, (_, i) => `https://example.com/${i}`),
    });
    expect(long.status).toBe(400);
    expect(long.json.error.message).toContain('500');
  });

  it('cancels a running batch', async () => {
    const urls = Array.from({ length: 6 }, () => site('/slow?ms=1500'));
    const { json } = await postJson(app.baseUrl, '/api/batch', { urls });
    const cancelResponse = await fetch(`${app.baseUrl}/api/batch/${json.id}`, {
      method: 'DELETE',
    });
    expect(cancelResponse.status).toBe(200);
    const summary = await waitForJob(app.baseUrl, 'batch', json.id);
    expect(summary.status).toBe('cancelled');
    const results = await jobResults(app.baseUrl, 'batch', json.id);
    expect(results.pages.length).toBeLessThan(6);
  });
});

describe('job lookup', () => {
  it('answers 404 for unknown and cross-kind job IDs', async () => {
    const unknown = await fetch(`${app.baseUrl}/api/crawl/00000000-0000-0000-0000-000000000000`);
    expect(unknown.status).toBe(404);
    const unknownJson: any = await unknown.json();
    expect(unknownJson.error.code).toBe('JOB_NOT_FOUND');

    const { json } = await postJson(app.baseUrl, '/api/crawl', { url: site('/site/') });
    await waitForJob(app.baseUrl, 'crawl', json.id);
    const crossKind = await fetch(`${app.baseUrl}/api/batch/${json.id}`);
    expect(crossKind.status).toBe(404);
  });
});

describe('the playground page', () => {
  it('serves the four mode tabs with every label linked to its control', async () => {
    const response = await fetch(`${app.baseUrl}/`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('role="tablist"');
    for (const mode of ['scrape', 'crawl', 'map', 'batch']) {
      expect(html).toContain(`id="tab-${mode}"`);
      expect(html).toContain(`id="panel-${mode}"`);
    }
    for (const id of [
      'url-input',
      'crawl-url-input',
      'crawl-max-pages',
      'crawl-max-depth',
      'crawl-external',
      'map-url-input',
      'map-limit',
      'batch-urls-input',
    ]) {
      expect(html).toContain(`for="${id}"`);
      expect(html).toContain(`id="${id}"`);
    }
  });
});

describe('the job store bounds', () => {
  it('expires finished jobs and never drops a running one', () => {
    const store = new JobStore(50, 2);
    const finished = store.create('batch');
    finished.status = 'done';
    finished.finishedAt = Date.now() - 10_000;
    const running = store.create('crawl');
    running.status = 'running';
    const fresh = store.create('batch');
    fresh.status = 'done';
    fresh.finishedAt = Date.now();
    store.sweep();
    expect(store.get(finished.id)).toBeUndefined();
    expect(store.get(running.id)).toBeDefined();
    expect(store.get(fresh.id)).toBeDefined();
  });

  it('drops the oldest finished jobs past the size cap', () => {
    const store = new JobStore(60_000, 2);
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const job = store.create('batch');
      job.status = 'done';
      job.finishedAt = Date.now() + i;
      ids.push(job.id);
    }
    store.sweep();
    expect(store.size).toBe(2);
    expect(store.get(ids[0] as string)).toBeUndefined();
    expect(store.get(ids[3] as string)).toBeDefined();
  });
});
