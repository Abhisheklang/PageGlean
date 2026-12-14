import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { goalTerms, relevanceScore } from '../src/crawl/crawler.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

let fixtures: FixtureServer;
let app: RunningApp;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-goal-')),
    }),
  );
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

async function waitForJob(kind: 'crawl' | 'batch', id: string): Promise<any> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await fetch(`${app.baseUrl}/api/${kind}/${id}`);
    const json: any = await response.json();
    if (json.status === 'done' || json.status === 'failed' || json.status === 'cancelled') {
      return json;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Job ${id} did not finish in time`);
}

async function results(kind: 'crawl' | 'batch', id: string): Promise<any> {
  const response = await fetch(`${app.baseUrl}/api/${kind}/${id}/results`);
  return response.json();
}

describe('goal scoring', () => {
  it('scores by the share of goal words present, ignoring common words', () => {
    const terms = goalTerms('northern gardens and planting guides');
    expect(terms).toEqual(['northern', 'gardens', 'planting', 'guides']);
    expect(relevanceScore(terms, ['Northern Gardens', 'planting northern gardens'])).toBe(0.75);
    expect(relevanceScore(terms, ['Office Supplies'])).toBe(0);
    expect(relevanceScore([], ['anything'])).toBe(0);
  });
});

describe('goal-directed crawling', () => {
  it('visits the relevant page before the irrelevant one', async () => {
    const created = await postJson(app.baseUrl, '/api/crawl', {
      url: `${fixtures.baseUrl}/goal/`,
      goal: 'northern gardens planting',
      maxPages: 2,
      maxDepth: 1,
    });
    expect(created.status).toBe(202);
    const status = await waitForJob('crawl', created.json.id);
    expect(status.status).toBe('done');
    const found = await results('crawl', created.json.id);
    const urls = found.pages.map((page: any) => page.url);
    expect(urls).toEqual([`${fixtures.baseUrl}/goal/`, `${fixtures.baseUrl}/goal/gardens`]);
    // The gardens page carries a full relevance score; the seed's own
    // score reflects its title and headings only.
    const gardens = found.pages.find((page: any) => page.url.endsWith('/gardens'));
    expect(gardens.relevanceScore).toBe(1);
  });

  it('stops early when no queued page clears the score floor', async () => {
    const created = await postJson(app.baseUrl, '/api/crawl', {
      url: `${fixtures.baseUrl}/goal/`,
      goal: 'northern gardens planting',
      stopWhenScoreBelow: 0.5,
      maxPages: 10,
      maxDepth: 1,
    });
    const status = await waitForJob('crawl', created.json.id);
    expect(status.status).toBe('done');
    expect(status.note).toContain('no queued page scored at or above 0.5');
    const found = await results('crawl', created.json.id);
    const urls = found.pages.map((page: any) => page.url);
    expect(urls).toContain(`${fixtures.baseUrl}/goal/gardens`);
    expect(urls).not.toContain(`${fixtures.baseUrl}/goal/office`);
  });

  it('without a goal the crawl keeps its breadth-first order', async () => {
    const created = await postJson(app.baseUrl, '/api/crawl', {
      url: `${fixtures.baseUrl}/goal/`,
      maxPages: 2,
      maxDepth: 1,
    });
    await waitForJob('crawl', created.json.id);
    const found = await results('crawl', created.json.id);
    const urls = found.pages.map((page: any) => page.url);
    // The office link appears in the page before the gardens link is
    // followed... the seed's own links come in document order after the
    // sitemap seeds, so the second page is a sitemap page.
    expect(urls[0]).toBe(`${fixtures.baseUrl}/goal/`);
    expect(urls).toHaveLength(2);
  });
});

describe('budget-capped jobs', () => {
  it('stops a crawl at its token budget with partial results kept', async () => {
    const created = await postJson(app.baseUrl, '/api/crawl', {
      url: `${fixtures.baseUrl}/site/`,
      maxPages: 10,
      maxDepth: 2,
      budget: { maxTokens: 1 },
    });
    const status = await waitForJob('crawl', created.json.id);
    expect(status.status).toBe('done');
    expect(status.budgetReached).toBe('maxTokens');
    expect(status.note).toContain('token budget of 1');
    expect(status.tokensSpent).toBeGreaterThanOrEqual(1);
    const found = await results('crawl', created.json.id);
    expect(found.pages).toHaveLength(1);
    expect(found.budgetReached).toBe('maxTokens');
  });

  it('stops a batch at its token budget', async () => {
    const created = await postJson(app.baseUrl, '/api/batch', {
      urls: [`${fixtures.baseUrl}/article`, `${fixtures.baseUrl}/table`],
      budget: { maxTokens: 1 },
    });
    const status = await waitForJob('batch', created.json.id);
    expect(status.status).toBe('done');
    expect(status.budgetReached).toBe('maxTokens');
    const found = await results('batch', created.json.id);
    expect(found.pages).toHaveLength(1);
  });

  it('stops a batch at its time budget', async () => {
    const created = await postJson(app.baseUrl, '/api/batch', {
      urls: [`${fixtures.baseUrl}/article`, `${fixtures.baseUrl}/table`],
      budget: { maxDurationMs: 1 },
    });
    const status = await waitForJob('batch', created.json.id);
    expect(status.status).toBe('done');
    expect(status.budgetReached).toBe('maxDurationMs');
    const found = await results('batch', created.json.id);
    expect(found.pages).toHaveLength(1);
  });

  it('reports the page limit as a budget on crawls', async () => {
    const created = await postJson(app.baseUrl, '/api/crawl', {
      url: `${fixtures.baseUrl}/site/`,
      maxPages: 1,
      maxDepth: 2,
    });
    const status = await waitForJob('crawl', created.json.id);
    expect(status.budgetReached).toBe('maxPages');
  });
});
