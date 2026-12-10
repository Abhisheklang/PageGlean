import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, testConfig, type RunningApp } from './helpers.js';

// Ownership between key holders. On a keys-required server, one key
// must not read, list or delete what another key created: jobs,
// snapshots, monitors and schedules answer 404 for another key's
// objects, as if they did not exist. Objects created without a key
// stay visible to everyone, and the owner keeps full access to its
// own. These tests are the regression proof for the cross-key read
// and delete demonstrated in the December 2026 audit follow-up.

const ADMIN = 'test-admin-token';

let fixtures: FixtureServer;
let app: RunningApp;
let keyA: string;
let keyB: string;

async function call(
  method: string,
  route: string,
  options: { body?: unknown; key?: string; token?: string } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.key) headers['authorization'] = `Bearer ${options.key}`;
  if (options.token) headers['authorization'] = `Bearer ${options.token}`;
  const response = await fetch(`${app.baseUrl}${route}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

async function createKey(name: string): Promise<string> {
  const created = await call('POST', '/api/keys', {
    body: { name, scopes: ['scrape', 'crawl', 'batch', 'extract', 'map', 'search', 'parse'] },
    token: ADMIN,
  });
  expect(created.status).toBe(201);
  return created.json.secret as string;
}

async function waitForJob(id: string, kind: string, key: string): Promise<any> {
  for (let i = 0; i < 50; i++) {
    const status = await call('GET', `/api/${kind}/${id}`, { key });
    if (status.json?.status === 'done' || status.json?.status === 'failed') return status.json;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('job did not finish');
}

beforeAll(async () => {
  fixtures = await startFixtureServer();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      adminToken: ADMIN,
      requireKeys: true,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-ownership-')),
      rateLimitMax: 100_000,
    }),
  );
  keyA = await createKey('Owner A');
  keyB = await createKey('Owner B');
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('cross-key ownership', () => {
  it('keeps one key from reading or cancelling another key job', async () => {
    const started = await call('POST', '/api/crawl', {
      body: { url: `${fixtures.baseUrl}/site/`, maxPages: 2 },
      key: keyA,
    });
    expect(started.status).toBe(202);
    const jobId = started.json.id as string;
    await waitForJob(jobId, 'crawl', keyA);

    const statusB = await call('GET', `/api/crawl/${jobId}`, { key: keyB });
    expect(statusB.status).toBe(404);
    const resultsB = await call('GET', `/api/crawl/${jobId}/results`, { key: keyB });
    expect(resultsB.status).toBe(404);
    const cancelB = await call('DELETE', `/api/crawl/${jobId}`, { key: keyB });
    expect(cancelB.status).toBe(404);

    const resultsA = await call('GET', `/api/crawl/${jobId}/results`, { key: keyA });
    expect(resultsA.status).toBe(200);
    expect(resultsA.json.pages.length).toBeGreaterThan(0);

    const listB = await call('GET', '/api/jobs', { key: keyB });
    expect(listB.status).toBe(200);
    expect(listB.json.jobs.some((job: any) => job.id === jobId)).toBe(false);
    const listA = await call('GET', '/api/jobs', { key: keyA });
    expect(listA.json.jobs.some((job: any) => job.id === jobId)).toBe(true);
  });

  it('keeps one key from reading another key snapshots', async () => {
    const scraped = await call('POST', '/api/scrape', {
      body: { url: `${fixtures.baseUrl}/article` },
      key: keyA,
    });
    expect(scraped.status).toBe(200);
    const snapshotId = scraped.json.snapshotId as string;
    expect(snapshotId).toBeTruthy();

    const readB = await call('GET', `/api/snapshots/${snapshotId}`, { key: keyB });
    expect(readB.status).toBe(404);
    const htmlB = await call('GET', `/api/snapshots/${snapshotId}/html`, { key: keyB });
    expect(htmlB.status).toBe(404);
    const extractB = await call('POST', '/api/extract', {
      body: { snapshotId, schema: { type: 'object', fields: { title: { type: 'string' } } } },
      key: keyB,
    });
    expect(extractB.status).toBe(404);

    const listB = await call('GET', '/api/snapshots', { key: keyB });
    expect(listB.json.snapshots.some((meta: any) => meta.id === snapshotId)).toBe(false);
    const listA = await call('GET', '/api/snapshots', { key: keyA });
    const mine = listA.json.snapshots.find((meta: any) => meta.id === snapshotId);
    expect(mine).toBeTruthy();
    expect(mine.ownerKeyId).toBeUndefined();

    const readA = await call('GET', `/api/snapshots/${snapshotId}`, { key: keyA });
    expect(readA.status).toBe(200);
    expect(readA.json.ownerKeyId).toBeUndefined();
  });

  it('keeps one key from reading, checking or deleting another key monitor', async () => {
    const created = await call('POST', '/api/monitors', {
      body: { url: `${fixtures.baseUrl}/article`, intervalMs: 60_000 },
      key: keyA,
    });
    expect(created.status).toBe(201);
    const monitorId = created.json.monitor.id as string;
    expect(created.json.monitor.ownerKeyId).toBeUndefined();

    const readB = await call('GET', `/api/monitors/${monitorId}`, { key: keyB });
    expect(readB.status).toBe(404);
    const checkB = await call('POST', `/api/monitors/${monitorId}/check`, { key: keyB });
    expect(checkB.status).toBe(404);
    const deleteB = await call('DELETE', `/api/monitors/${monitorId}`, { key: keyB });
    expect(deleteB.status).toBe(404);

    const listB = await call('GET', '/api/monitors', { key: keyB });
    expect(listB.json.monitors.some((monitor: any) => monitor.id === monitorId)).toBe(false);

    const readA = await call('GET', `/api/monitors/${monitorId}`, { key: keyA });
    expect(readA.status).toBe(200);
    const deleteA = await call('DELETE', `/api/monitors/${monitorId}`, { key: keyA });
    expect(deleteA.status).toBe(200);
  });

  it('keeps one key from reading, running or deleting another key schedule', async () => {
    const created = await call('POST', '/api/schedules', {
      body: { kind: 'crawl', url: `${fixtures.baseUrl}/site/`, intervalMs: 3_600_000, crawl: { maxPages: 2 } },
      key: keyA,
    });
    expect(created.status).toBe(201);
    const scheduleId = created.json.schedule.id as string;
    expect(created.json.schedule.ownerKeyId).toBeUndefined();

    const readB = await call('GET', `/api/schedules/${scheduleId}`, { key: keyB });
    expect(readB.status).toBe(404);
    const runB = await call('POST', `/api/schedules/${scheduleId}/run`, { key: keyB });
    expect(runB.status).toBe(404);
    const deleteB = await call('DELETE', `/api/schedules/${scheduleId}`, { key: keyB });
    expect(deleteB.status).toBe(404);

    const listB = await call('GET', '/api/schedules', { key: keyB });
    expect(listB.json.schedules.some((schedule: any) => schedule.id === scheduleId)).toBe(false);

    const deleteA = await call('DELETE', `/api/schedules/${scheduleId}`, { key: keyA });
    expect(deleteA.status).toBe(200);
  });

  it('keeps one key from exporting another key job or snapshots', async () => {
    const started = await call('POST', '/api/batch', {
      body: { urls: [`${fixtures.baseUrl}/article`] },
      key: keyA,
    });
    expect(started.status).toBe(202);
    const jobId = started.json.id as string;
    await waitForJob(jobId, 'batch', keyA);

    const exportB = await call('POST', '/api/export/quarry', { body: { jobId }, key: keyB });
    expect(exportB.status).toBe(404);
    const exportA = await call('POST', '/api/export/quarry', { body: { jobId }, key: keyA });
    expect(exportA.status).toBe(200);
    expect(exportA.json.path).toBeUndefined();
  });
});
