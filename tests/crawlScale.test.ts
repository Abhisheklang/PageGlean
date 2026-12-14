import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCrawl, type CrawlOptions } from '../src/crawl/crawler.js';
import { JobStore, type Job } from '../src/jobs/store.js';
import type { ScrapeService } from '../src/scrape/service.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import {
  jobResults,
  listenApp,
  postJson,
  testConfig,
  waitForJob,
  type RunningApp,
} from './helpers.js';

const execFileAsync = promisify(execFile);

// Crawl scale: strategies, concurrency, path budgets, crawl delay,
// frontier pause/resume, persistence across a restart, and the
// generated scraper script. The strategy and scheduling tests run
// the crawler against a stub scrape service with a known link graph,
// so order and timing can be checked exactly.

interface StubPage {
  title: string;
  links: Array<{ url: string; anchor?: string }>;
  markdown?: string;
}

function stubService(
  pages: Map<string, StubPage>,
  options: {
    delayMs?: number;
    onPage?: (url: string, count: number) => void;
  } = {},
): { service: ScrapeService; starts: Array<{ url: string; at: number }>; maxConcurrent: () => number; maxPerHost: () => number } {
  const starts: Array<{ url: string; at: number }> = [];
  let active = 0;
  let maxActive = 0;
  const activeByHost = new Map<string, number>();
  let maxHost = 0;
  let count = 0;
  const service = {
    async scrapeInternal(url: string) {
      const host = new URL(url).host;
      starts.push({ url, at: Date.now() });
      active += 1;
      maxActive = Math.max(maxActive, active);
      const hostActive = (activeByHost.get(host) ?? 0) + 1;
      activeByHost.set(host, hostActive);
      maxHost = Math.max(maxHost, hostActive);
      try {
        if (options.delayMs) {
          await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        }
        count += 1;
        options.onPage?.(url, count);
        const page = pages.get(url);
        if (!page) throw new Error(`stub has no page ${url}`);
        return {
          result: {
            url,
            finalUrl: url,
            status: 200,
            title: page.title,
            description: null,
            markdown: page.markdown ?? `# ${page.title}\n\nStub page body text.`,
            links: page.links.map((link) => link.url),
            engine: 'fetch' as const,
            quality: { score: 90, textLength: 100, linkDensity: 0, escalatedToBrowser: false },
            tokens: { rawHtml: 10, markdown: 5, savedPercent: 50 },
            fetchTimeMs: 1,
            warnings: [],
          },
          html: '',
          linkAnchors: new Map(page.links.map((link) => [link.url, link.anchor ?? ''])),
        };
      } finally {
        active -= 1;
        activeByHost.set(host, (activeByHost.get(host) ?? 1) - 1);
      }
    },
    async attachSnapshotTags() {},
  };
  return {
    service: service as unknown as ScrapeService,
    starts,
    maxConcurrent: () => maxActive,
    maxPerHost: () => maxHost,
  };
}

function makeJob(): Job {
  const store = new JobStore(60_000, 10);
  return store.create('crawl');
}

const BASE = 'http://127.0.0.1:9';
function graphPages(): Map<string, StubPage> {
  const page = (title: string, links: string[]): StubPage => ({
    title,
    links: links.map((url) => ({ url })),
  });
  return new Map([
    [`${BASE}/`, page('Home', [`${BASE}/a`, `${BASE}/b`])],
    [`${BASE}/a`, page('A', [`${BASE}/a/1`, `${BASE}/a/2`])],
    [`${BASE}/b`, page('B', [`${BASE}/b/1`])],
    [`${BASE}/a/1`, page('A1', [])],
    [`${BASE}/a/2`, page('A2', [])],
    [`${BASE}/b/1`, page('B1', [])],
  ]);
}

const crawlOptions = (extra: Partial<CrawlOptions> = {}): CrawlOptions => ({
  maxPages: 50,
  maxDepth: 5,
  includePatterns: [],
  excludePatterns: [],
  allowExternalLinks: false,
  useSitemap: false,
  ...extra,
});

const unitConfig = () =>
  testConfig({
    allowPrivateAddresses: true,
    dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-crawl-unit-')),
  });

describe('crawl strategies', () => {
  it('bfs visits in discovery order and dfs goes deep first', async () => {
    const bfsJob = makeJob();
    const bfs = stubService(graphPages());
    await runCrawl(bfsJob, bfs.service, unitConfig(), `${BASE}/`, crawlOptions({ strategy: 'bfs' }));
    expect(bfsJob.pages.map((page) => page.url)).toEqual([
      `${BASE}/`,
      `${BASE}/a`,
      `${BASE}/b`,
      `${BASE}/a/1`,
      `${BASE}/a/2`,
      `${BASE}/b/1`,
    ]);

    const dfsJob = makeJob();
    const dfs = stubService(graphPages());
    await runCrawl(dfsJob, dfs.service, unitConfig(), `${BASE}/`, crawlOptions({ strategy: 'dfs' }));
    expect(dfsJob.pages.map((page) => page.url)).toEqual([
      `${BASE}/`,
      `${BASE}/a`,
      `${BASE}/a/1`,
      `${BASE}/a/2`,
      `${BASE}/b`,
      `${BASE}/b/1`,
    ]);
  });

  it('best-first prefers pages many read pages link to', async () => {
    const page = (title: string, links: string[]): StubPage => ({
      title,
      links: links.map((url) => ({ url })),
    });
    const pages = new Map([
      [`${BASE}/`, page('Home', [`${BASE}/a`, `${BASE}/b`])],
      [`${BASE}/a`, page('A', [`${BASE}/popular`, `${BASE}/a-only`])],
      [`${BASE}/b`, page('B', [`${BASE}/popular`])],
      [`${BASE}/popular`, page('Popular', [])],
      [`${BASE}/a-only`, page('A only', [])],
    ]);
    const job = makeJob();
    const stub = stubService(pages);
    await runCrawl(job, stub.service, unitConfig(), `${BASE}/`, crawlOptions({ strategy: 'best-first' }));
    const urls = job.pages.map((entry) => entry.url);
    expect(urls.indexOf(`${BASE}/popular`)).toBeLessThan(urls.indexOf(`${BASE}/a-only`));
  });

  it('adaptive prunes links out of zero-scoring pages', async () => {
    const pages = new Map<string, StubPage>([
      [
        `${BASE}/`,
        {
          title: 'Home',
          links: [
            { url: `${BASE}/gardens`, anchor: 'northern gardens planting' },
            { url: `${BASE}/office`, anchor: 'our office history' },
          ],
        },
      ],
      [
        `${BASE}/gardens`,
        {
          title: 'Northern gardens planting',
          markdown: '# Northern gardens\n\nPlanting guides for cold gardens.',
          links: [{ url: `${BASE}/gardens/deep`, anchor: 'more gardens planting' }],
        },
      ],
      [
        `${BASE}/office`,
        {
          title: 'Office history',
          markdown: '# Office history\n\nThe team and the building.',
          links: [{ url: `${BASE}/office/deep`, anchor: 'more office' }],
        },
      ],
      [`${BASE}/gardens/deep`, { title: 'Gardens deep', links: [] }],
      [`${BASE}/office/deep`, { title: 'Office deep', links: [] }],
    ]);
    const job = makeJob();
    const stub = stubService(pages);
    await runCrawl(
      job,
      stub.service,
      unitConfig(),
      `${BASE}/`,
      crawlOptions({ strategy: 'adaptive', goal: 'northern gardens planting' }),
    );
    const urls = job.pages.map((entry) => entry.url);
    expect(urls).toContain(`${BASE}/gardens/deep`);
    expect(urls).not.toContain(`${BASE}/office/deep`);
    expect(job.note).toContain('adaptive');
  });

  it('crawls more than 100 pages when the limit allows', async () => {
    const pages = new Map<string, StubPage>();
    for (let index = 0; index < 200; index += 1) {
      pages.set(`${BASE}/p${index}`, {
        title: `Page ${index}`,
        links: [1, 2, 3]
          .filter((step) => index + step < 200)
          .map((step) => ({ url: `${BASE}/p${index + step}` })),
      });
    }
    const job = makeJob();
    const stub = stubService(pages);
    await runCrawl(
      job,
      stub.service,
      unitConfig(),
      `${BASE}/p0`,
      crawlOptions({ maxPages: 150, maxDepth: 200 }),
    );
    expect(job.pages).toHaveLength(150);
    expect(job.budgetReached).toBe('maxPages');
  });
});

describe('crawl scheduling', () => {
  it('runs pages concurrently with a per-domain cap', async () => {
    const other = 'http://127.0.0.2:9';
    const pages = new Map<string, StubPage>();
    const links: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      pages.set(`${BASE}/x${index}`, { title: `X${index}`, links: [] });
      pages.set(`${other}/y${index}`, { title: `Y${index}`, links: [] });
      links.push(`${BASE}/x${index}`, `${other}/y${index}`);
    }
    pages.set(`${BASE}/`, { title: 'Home', links: links.map((url) => ({ url })) });
    const job = makeJob();
    const stub = stubService(pages, { delayMs: 40 });
    const startedAt = Date.now();
    await runCrawl(
      job,
      stub.service,
      unitConfig(),
      `${BASE}/`,
      crawlOptions({ concurrency: 4, perDomainConcurrency: 2, allowedDomains: ['127.0.0.2'] }),
    );
    expect(job.pages).toHaveLength(9);
    expect(stub.maxConcurrent()).toBeGreaterThanOrEqual(3);
    expect(stub.maxPerHost()).toBeLessThanOrEqual(2);
    // Nine 40 ms pages one at a time would take over 360 ms.
    expect(Date.now() - startedAt).toBeLessThan(320);
  });

  it('keeps the crawl delay between page starts on one domain', async () => {
    const job = makeJob();
    const stub = stubService(graphPages());
    await runCrawl(
      job,
      stub.service,
      unitConfig(),
      `${BASE}/`,
      crawlOptions({ crawlDelayMs: 120, maxPages: 3 }),
    );
    expect(stub.starts).toHaveLength(3);
    for (let index = 1; index < stub.starts.length; index += 1) {
      const gap = (stub.starts[index]?.at ?? 0) - (stub.starts[index - 1]?.at ?? 0);
      expect(gap).toBeGreaterThanOrEqual(110);
    }
  });

  it('enforces per-path budgets and says what it skipped', async () => {
    const job = makeJob();
    const stub = stubService(graphPages());
    await runCrawl(
      job,
      stub.service,
      unitConfig(),
      `${BASE}/`,
      crawlOptions({ pathBudgets: [{ pattern: '*/a/*', maxPages: 1 }] }),
    );
    const urls = job.pages.map((page) => page.url);
    expect(urls.filter((url) => url.includes('/a/'))).toHaveLength(1);
    expect(urls).toContain(`${BASE}/b/1`);
    expect(job.note).toContain('per-path budget');
  });

  it('pauses with a saved frontier and resumes without duplicates', async () => {
    const job = makeJob();
    const stub = stubService(graphPages(), {
      onPage: (_url, count) => {
        if (count === 2) job.pauseRequested = true;
      },
    });
    await runCrawl(job, stub.service, unitConfig(), `${BASE}/`, crawlOptions());
    expect(job.pages).toHaveLength(2);
    expect(job.frontier?.queue.length).toBeGreaterThan(0);

    job.pauseRequested = false;
    const resumed = stubService(graphPages());
    await runCrawl(job, resumed.service, unitConfig(), `${BASE}/`, crawlOptions());
    const urls = job.pages.map((page) => page.url);
    expect(urls).toHaveLength(6);
    expect(new Set(urls).size).toBe(6);
  });
});

describe('job persistence', () => {
  it('writes jobs atomically and reads them back', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pageglean-jobs-persist-'));
    const store = new JobStore(60_000, 10, { persistDir: dir });
    const job = store.create('batch', 'http://example.com/', {
      request: { kind: 'batch', urls: ['http://example.com/'] },
    });
    job.status = 'done';
    job.finishedAt = Date.now();
    job.pages.push({
      url: 'http://example.com/',
      finalUrl: 'http://example.com/',
      status: 200,
      title: 'Example',
      markdown: '# Example',
    });
    await store.flush();
    const raw = readFileSync(path.join(dir, 'jobs.json'), 'utf8');
    expect(JSON.parse(raw).jobs).toHaveLength(1);

    const reopened = new JobStore(60_000, 10, { persistDir: dir });
    const loaded = reopened.get(job.id);
    expect(loaded?.status).toBe('done');
    expect(loaded?.pages[0]?.markdown).toBe('# Example');
  });
});

let fixtures: FixtureServer;

beforeAll(async () => {
  fixtures = await startFixtureServer();
});

afterAll(async () => {
  await fixtures.close();
});

describe('persistence across a restart', () => {
  it('resumes a running batch from its saved position', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'pageglean-restart-'));
    // A job as a crashed process would have left it: running, one
    // page recorded, the next position saved.
    const store = new JobStore(30 * 60 * 1000, 100, { persistDir: dataDir });
    const urls = [`${fixtures.baseUrl}/article`, `${fixtures.baseUrl}/table`];
    const job = store.create('batch', urls[0], {
      request: { kind: 'batch', urls },
    });
    job.status = 'running';
    job.startedAt = Date.now();
    job.totalDiscovered = 2;
    job.batchIndex = 1;
    job.pages.push({
      url: urls[0] as string,
      finalUrl: urls[0] as string,
      status: 200,
      title: 'Gardens of the North',
      markdown: '# Gardens of the North',
    });
    await store.flush();

    const app: RunningApp = await listenApp(
      testConfig({ allowPrivateAddresses: true, rateLimitMax: 100_000, dataDir }),
    );
    try {
      const summary = await waitForJob(app.baseUrl, 'batch', job.id);
      expect(summary.status).toBe('done');
      expect(summary.resumedCount).toBe(1);
      const results = await jobResults(app.baseUrl, 'batch', job.id);
      expect(results.pages.map((page: any) => page.url)).toEqual(urls);
    } finally {
      await app.close();
    }
  });

  it('keeps a paused job paused across a restart, then resumes it', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'pageglean-paused-'));
    const config = () =>
      testConfig({ allowPrivateAddresses: true, rateLimitMax: 100_000, dataDir });
    const first = await listenApp(config());
    let jobId = '';
    try {
      const urls = Array.from({ length: 4 }, () => `${fixtures.baseUrl}/slow?ms=400`);
      const started = await postJson(first.baseUrl, '/api/batch', { urls });
      jobId = started.json.id;
      const pause = await fetch(`${first.baseUrl}/api/batch/${jobId}/pause`, { method: 'POST' });
      expect(pause.status).toBe(200);
      const deadline = Date.now() + 10_000;
      for (;;) {
        const summary: any = await (await fetch(`${first.baseUrl}/api/batch/${jobId}`)).json();
        if (summary.status === 'paused') break;
        if (Date.now() > deadline) throw new Error(`job did not pause: ${JSON.stringify(summary)}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally {
      await first.close();
    }
    // Let the coalesced persistence write land.
    await new Promise((resolve) => setTimeout(resolve, 200));

    const second = await listenApp(config());
    try {
      const summary: any = await (await fetch(`${second.baseUrl}/api/batch/${jobId}`)).json();
      expect(summary.status).toBe('paused');
      const resume = await fetch(`${second.baseUrl}/api/batch/${jobId}/resume`, {
        method: 'POST',
      });
      expect(resume.status).toBe(200);
      const finished = await waitForJob(second.baseUrl, 'batch', jobId);
      expect(finished.status).toBe('done');
      expect(finished.progress.succeeded).toBe(4);
    } finally {
      await second.close();
    }
  });

  it('rejects pause and resume in the wrong state', async () => {
    const app = await listenApp(
      testConfig({
        allowPrivateAddresses: true,
        rateLimitMax: 100_000,
        dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-pause-state-')),
      }),
    );
    try {
      const started = await postJson(app.baseUrl, '/api/crawl', {
        url: `${fixtures.baseUrl}/site/`,
        maxPages: 1,
        maxDepth: 0,
      });
      await waitForJob(app.baseUrl, 'crawl', started.json.id);
      const pause = await fetch(`${app.baseUrl}/api/crawl/${started.json.id}/pause`, {
        method: 'POST',
      });
      expect(pause.status).toBe(409);
      const resume = await fetch(`${app.baseUrl}/api/crawl/${started.json.id}/resume`, {
        method: 'POST',
      });
      expect(resume.status).toBe(409);
    } finally {
      await app.close();
    }
  });
});

describe('crawl options over the API', () => {
  it('accepts maxPages over 100 and rejects adaptive without a goal', async () => {
    const app = await listenApp(
      testConfig({
        allowPrivateAddresses: true,
        rateLimitMax: 100_000,
        dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-crawl-api-')),
      }),
    );
    try {
      const started = await postJson(app.baseUrl, '/api/crawl', {
        url: `${fixtures.baseUrl}/site/`,
        maxPages: 250,
        strategy: 'dfs',
        concurrency: 2,
        perDomainConcurrency: 1,
      });
      expect(started.status).toBe(202);
      const summary = await waitForJob(app.baseUrl, 'crawl', started.json.id);
      expect(summary.status).toBe('done');
      expect(summary.progress.succeeded).toBe(5);

      const adaptive = await postJson(app.baseUrl, '/api/crawl', {
        url: `${fixtures.baseUrl}/site/`,
        strategy: 'adaptive',
      });
      expect(adaptive.status).toBe(400);
      expect(adaptive.json.error.message).toContain('goal');
    } finally {
      await app.close();
    }
  });

  it('sitemap-only crawls do not follow links', async () => {
    const app = await listenApp(
      testConfig({
        allowPrivateAddresses: true,
        rateLimitMax: 100_000,
        dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-sitemap-only-')),
      }),
    );
    try {
      const started = await postJson(app.baseUrl, '/api/crawl', {
        url: `${fixtures.baseUrl}/site/`,
        sitemapOnly: true,
        maxPages: 50,
        maxDepth: 5,
      });
      await waitForJob(app.baseUrl, 'crawl', started.json.id);
      const results = await jobResults(app.baseUrl, 'crawl', started.json.id);
      const urls = results.pages.map((page: any) => page.url);
      // The deepest page is reachable only by following links.
      expect(urls).not.toContain(`${fixtures.baseUrl}/site/deep/deeper`);
      expect(urls).toContain(`${fixtures.baseUrl}/site/deep`);
    } finally {
      await app.close();
    }
  });

  it('exports a standalone scraper script with no secret in it', async () => {
    const app = await listenApp(
      testConfig({
        allowPrivateAddresses: true,
        rateLimitMax: 100_000,
        dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-script-')),
      }),
    );
    try {
      const started = await postJson(app.baseUrl, '/api/crawl', {
        url: `${fixtures.baseUrl}/site/`,
        maxPages: 10,
        maxDepth: 2,
        webhook: { url: `${fixtures.baseUrl}/hook`, secret: 'supersecret123' },
      });
      expect(started.status).toBe(202);
      await waitForJob(app.baseUrl, 'crawl', started.json.id);
      const response = await fetch(`${app.baseUrl}/api/crawl/${started.json.id}/script`);
      expect(response.status).toBe(200);
      const script = await response.text();
      expect(script).toContain(fixtures.baseUrl);
      expect(script).not.toContain('supersecret123');

      const dir = mkdtempSync(path.join(tmpdir(), 'pageglean-script-run-'));
      const file = path.join(dir, 'crawl.mjs');
      writeFileSync(file, script, 'utf8');
      const { stdout } = await execFileAsync('node', [file], { timeout: 30_000 });
      const lines = stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const urls = lines.map((line: any) => line.url);
      expect(urls).toContain(`${fixtures.baseUrl}/site/`);
      expect(urls).toContain(`${fixtures.baseUrl}/site/a`);
      const blocked = lines.find((line: any) => line.url === `${fixtures.baseUrl}/site/blocked`);
      expect(blocked?.skipped).toContain('robots');
    } finally {
      await app.close();
    }
  });
});
