import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

// Streaming results: crawl and batch jobs stream one NDJSON line per
// finished page while they run, then a summary line, and the
// connection closes.

let fixtures: FixtureServer;
let app: RunningApp;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-stream-')),
    }),
  );
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

async function readStream(url: string): Promise<any[]> {
  const response = await fetch(url);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('application/x-ndjson');
  const text = await response.text();
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

describe('batch streaming', () => {
  it('streams each page as it finishes, then a summary, matching the stored results', async () => {
    const started = await postJson(app.baseUrl, '/api/batch', {
      urls: [`${fixtures.baseUrl}/article`, `${fixtures.baseUrl}/table`, `${fixtures.baseUrl}/missing`],
    });
    expect(started.status).toBe(202);
    const lines = await readStream(`${app.baseUrl}/api/batch/${started.json.id}/stream`);
    const pages = lines.filter((line) => line.type === 'page');
    const failures = lines.filter((line) => line.type === 'failure');
    const summaries = lines.filter((line) => line.type === 'summary');
    expect(pages).toHaveLength(2);
    expect(failures).toHaveLength(1);
    expect(failures[0].failure.url).toContain('/missing');
    expect(summaries).toHaveLength(1);
    expect(lines[lines.length - 1]?.type).toBe('summary');
    expect(summaries[0].summary.status).toBe('done');
    expect(summaries[0].summary.progress.succeeded).toBe(2);
    const pageUrls = pages.map((line) => line.page.url).sort();
    expect(pageUrls).toEqual([`${fixtures.baseUrl}/article`, `${fixtures.baseUrl}/table`].sort());
    for (const line of pages) {
      expect(typeof line.page.markdown).toBe('string');
      expect(line.page.markdown.length).toBeGreaterThan(0);
    }
  });

  it('streams a job that already finished, all at once', async () => {
    const started = await postJson(app.baseUrl, '/api/batch', {
      urls: [`${fixtures.baseUrl}/article`],
    });
    // Wait for the job to end through the ordinary status endpoint.
    const deadline = Date.now() + 30_000;
    for (;;) {
      const status = await fetch(`${app.baseUrl}/api/batch/${started.json.id}`);
      const json: any = await status.json();
      if (json.status === 'done') break;
      if (Date.now() > deadline) throw new Error('job did not finish');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const lines = await readStream(`${app.baseUrl}/api/batch/${started.json.id}/stream`);
    expect(lines.map((line) => line.type)).toEqual(['page', 'summary']);
  });

  it('answers 404 for a stream of a job that does not exist', async () => {
    const response = await fetch(`${app.baseUrl}/api/batch/no-such-id/stream`);
    expect(response.status).toBe(404);
  });
});

describe('crawl streaming', () => {
  it('streams the crawled pages and ends with a summary', async () => {
    const started = await postJson(app.baseUrl, '/api/crawl', {
      url: `${fixtures.baseUrl}/site/`,
      maxPages: 4,
      maxDepth: 1,
    });
    expect(started.status).toBe(202);
    const lines = await readStream(`${app.baseUrl}/api/crawl/${started.json.id}/stream`);
    const pages = lines.filter((line) => line.type === 'page');
    expect(pages.length).toBeGreaterThanOrEqual(2);
    expect(lines[lines.length - 1]?.type).toBe('summary');
    expect(lines[lines.length - 1]?.summary.kind).toBe('crawl');
  });
});
