import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { diffMarkdown } from '../src/monitors/diff.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

let fixtures: FixtureServer;
let app: RunningApp;
let dataDir: string;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  dataDir = await mkdtemp(path.join(tmpdir(), 'pageglean-monitors-'));
  app = await listenApp(testConfig({ allowPrivateAddresses: true, dataDir }));
});

afterAll(async () => {
  fixtures.setWatchedVersion(1);
  await app.close();
  await fixtures.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function getJson(pathName: string): Promise<{ status: number; json: any }> {
  const response = await fetch(`${app.baseUrl}${pathName}`);
  return { status: response.status, json: await response.json() };
}

describe('semantic markdown diff', () => {
  it('sees heading and paragraph changes and ignores identical content', () => {
    const before = {
      title: 'Notice',
      markdown: '# Notice\n\nFirst paragraph stays.\n\n## Harvest Notes\n\nSecond paragraph goes away.',
    };
    const after = {
      title: 'Notice',
      markdown: '# Notice\n\nFirst paragraph stays.\n\nSecond paragraph was rewritten.',
    };
    const diff = diffMarkdown(before, after);
    expect(diff.changed).toBe(true);
    expect(diff.headingsRemoved).toEqual(['Harvest Notes']);
    expect(diff.paragraphsChanged).toBe(1);
    expect(diffMarkdown(before, before).changed).toBe(false);
  });
});

describe('monitors', () => {
  it('creates a monitor, baselines the first check, then detects the change', async () => {
    const created = await postJson(app.baseUrl, '/api/monitors', {
      url: `${fixtures.baseUrl}/watched`,
      intervalMs: 60000,
    });
    expect(created.status).toBe(201);
    const monitorId = created.json.monitor.id as string;

    const first = await postJson(app.baseUrl, `/api/monitors/${monitorId}/check`, {});
    expect(first.status).toBe(200);
    expect(first.json.change.baseline).toBe(true);
    expect(first.json.change.changed).toBe(false);

    const second = await postJson(app.baseUrl, `/api/monitors/${monitorId}/check`, {});
    expect(second.json.change.changed).toBe(false);

    fixtures.setWatchedVersion(2);
    try {
      const third = await postJson(app.baseUrl, `/api/monitors/${monitorId}/check`, {});
      expect(third.json.change.changed).toBe(true);
      expect(third.json.change.titleChanged).toBe(true);
      expect(third.json.change.headingsRemoved).toContain('Ferry times');
      expect(third.json.change.headingsAdded).toContain('Ferry times and tides');
      expect(third.json.change.paragraphsChanged).toBeGreaterThanOrEqual(1);

      const changes = await getJson(`/api/monitors/${monitorId}/changes`);
      expect(changes.json.count).toBe(3);

      const list = await getJson('/api/monitors');
      const monitor = list.json.monitors.find((entry: any) => entry.id === monitorId);
      expect(monitor.checks).toBe(3);
      expect(monitor.lastSnapshotId).toBe(third.json.change.snapshotId);
    } finally {
      fixtures.setWatchedVersion(1);
    }

    const removed = await fetch(`${app.baseUrl}/api/monitors/${monitorId}`, { method: 'DELETE' });
    expect(removed.status).toBe(200);
    const gone = await getJson(`/api/monitors/${monitorId}`);
    expect(gone.status).toBe(404);
  });

  it('refuses a second check started while one is already running', async () => {
    const created = await postJson(app.baseUrl, '/api/monitors', {
      url: `${fixtures.baseUrl}/watched`,
      intervalMs: 60000,
    });
    const monitorId = created.json.monitor.id as string;
    const [first, second] = await Promise.all([
      postJson(app.baseUrl, `/api/monitors/${monitorId}/check`, {}),
      postJson(app.baseUrl, `/api/monitors/${monitorId}/check`, {}),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const changes = await getJson(`/api/monitors/${monitorId}/changes`);
    expect(changes.json.count).toBe(1);
    await fetch(`${app.baseUrl}/api/monitors/${monitorId}`, { method: 'DELETE' });
  });

  it('refuses an interval below the documented minimum', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/monitors', {
      url: `${fixtures.baseUrl}/watched`,
      intervalMs: 1000,
    });
    expect(status).toBe(400);
    expect(json.error.message).toContain('60000');
  });
});

describe('schedules', () => {
  it('runs a monitor schedule and stores a digest of the changes', async () => {
    const created = await postJson(app.baseUrl, '/api/monitors', {
      url: `${fixtures.baseUrl}/watched`,
      intervalMs: 60000,
    });
    const monitorId = created.json.monitor.id as string;
    await postJson(app.baseUrl, `/api/monitors/${monitorId}/check`, {});

    const scheduleCreated = await postJson(app.baseUrl, '/api/schedules', {
      kind: 'monitor',
      monitorId,
      intervalMs: 60000,
    });
    expect(scheduleCreated.status).toBe(201);
    const scheduleId = scheduleCreated.json.schedule.id as string;

    fixtures.setWatchedVersion(2);
    try {
      const ran = await postJson(app.baseUrl, `/api/schedules/${scheduleId}/run`, {});
      expect(ran.status).toBe(200);
      expect(ran.json.schedule.runs).toBe(1);
      expect(ran.json.schedule.lastDigest).toContain('Ferry times');
    } finally {
      fixtures.setWatchedVersion(1);
    }

    const removed = await fetch(`${app.baseUrl}/api/schedules/${scheduleId}`, { method: 'DELETE' });
    expect(removed.status).toBe(200);
  });

  it('runs a crawl schedule and digests the finished crawl', async () => {
    const scheduleCreated = await postJson(app.baseUrl, '/api/schedules', {
      kind: 'crawl',
      url: `${fixtures.baseUrl}/site/`,
      intervalMs: 60000,
      crawl: { maxPages: 3, maxDepth: 1 },
    });
    expect(scheduleCreated.status).toBe(201);
    const scheduleId = scheduleCreated.json.schedule.id as string;

    const ran = await postJson(app.baseUrl, `/api/schedules/${scheduleId}/run`, {});
    expect(ran.status).toBe(200);
    expect(ran.json.schedule.lastJobId).toBeDefined();

    // The crawl runs as an ordinary job; wait for it, then the digest
    // lands on the schedule.
    let digest: string | null = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const read = await getJson(`/api/schedules/${scheduleId}`);
      digest = read.json.schedule.lastDigest;
      if (digest && digest.includes('pages')) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(digest).toContain('Crawl of');
    expect(digest).toContain('pages');

    await fetch(`${app.baseUrl}/api/schedules/${scheduleId}`, { method: 'DELETE' });
  });

  it('refuses a monitor schedule for an unknown monitor', async () => {
    const { status } = await postJson(app.baseUrl, '/api/schedules', {
      kind: 'monitor',
      monitorId: '00000000-0000-0000-0000-000000000000',
      intervalMs: 60000,
    });
    expect(status).toBe(404);
  });

  it('deleting a monitor deletes its schedules with it', async () => {
    const created = await postJson(app.baseUrl, '/api/monitors', {
      url: `${fixtures.baseUrl}/watched`,
      intervalMs: 60000,
    });
    const monitorId = created.json.monitor.id as string;
    const scheduleCreated = await postJson(app.baseUrl, '/api/schedules', {
      kind: 'monitor',
      monitorId,
      intervalMs: 1800000,
    });
    expect(scheduleCreated.status).toBe(201);
    const scheduleId = scheduleCreated.json.schedule.id as string;

    const removed = await fetch(`${app.baseUrl}/api/monitors/${monitorId}`, { method: 'DELETE' });
    expect(removed.status).toBe(200);
    const removedJson = (await removed.json()) as { schedulesDeleted?: number };
    expect(removedJson.schedulesDeleted).toBe(1);

    const list = await getJson('/api/schedules');
    expect(list.json.schedules.some((entry: any) => entry.id === scheduleId)).toBe(false);
  });
});
