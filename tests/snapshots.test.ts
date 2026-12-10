import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SnapshotStore } from '../src/snapshots/store.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

let fixtures: FixtureServer;
let app: RunningApp;
let dataDir: string;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  dataDir = mkdtempSync(path.join(tmpdir(), 'pageglean-snapshots-'));
  app = await listenApp(
    testConfig({ allowPrivateAddresses: true, rateLimitMax: 100_000, dataDir }),
  );
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('the snapshot archive', () => {
  it('stores every scrape and serves it back by ID', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/article`,
    });
    expect(status).toBe(200);
    expect(json.snapshotId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    const listResponse = await fetch(`${app.baseUrl}/api/snapshots`);
    const list: any = await listResponse.json();
    expect(list.count).toBe(1);
    expect(list.bytesUsed).toBeGreaterThan(0);
    expect(list.bytesCap).toBeGreaterThan(list.bytesUsed);
    const meta = list.snapshots[0];
    expect(meta.id).toBe(json.snapshotId);
    expect(meta.url).toBe(`${fixtures.baseUrl}/article`);
    expect(meta.status).toBe(200);
    expect(meta.engine).toBe('fetch');
    expect(meta.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof meta.qualityScore).toBe('number');
    expect(meta.fetchedAt).toBeTruthy();

    const oneResponse = await fetch(`${app.baseUrl}/api/snapshots/${json.snapshotId}`);
    const one: any = await oneResponse.json();
    expect(one.markdown).toContain('Gardens of the North');

    const htmlResponse = await fetch(`${app.baseUrl}/api/snapshots/${json.snapshotId}/html`);
    expect(htmlResponse.status).toBe(200);
    expect(htmlResponse.headers.get('content-type')).toContain('text/plain');
    expect(htmlResponse.headers.get('content-disposition')).toContain('attachment');
    const html = await htmlResponse.text();
    expect(html).toContain('<title>The Fixture Times');
    // The stored hash is over exactly these bytes.
    expect(createHash('sha256').update(html, 'utf8').digest('hex')).toBe(meta.contentHash);
  });

  it('answers 404 for unknown and malformed IDs', async () => {
    const unknown = await fetch(
      `${app.baseUrl}/api/snapshots/00000000-0000-0000-0000-000000000000`,
    );
    expect(unknown.status).toBe(404);
    const unknownJson: any = await unknown.json();
    expect(unknownJson.error.code).toBe('SNAPSHOT_NOT_FOUND');
    const malformed = await fetch(`${app.baseUrl}/api/snapshots/not-an-id`);
    expect(malformed.status).toBe(404);
  });
});

describe('the snapshot store bounds', () => {
  it('skips a snapshot that would pass the size cap', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pageglean-snapcap-'));
    const store = new SnapshotStore(dir, 50);
    const saved = await store.save({
      url: 'https://example.com/',
      requestedUrl: 'https://example.com/',
      status: 200,
      engine: 'fetch',
      qualityScore: 10,
      html: '<html><body>more than one hundred bytes of page, written out so the cap is passed</body></html>',
      markdown: 'text',
    });
    expect(saved).toBeNull();
    expect(await store.list()).toEqual([]);
  });

  it('holds the cap under concurrent saves', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pageglean-snaprace-'));
    const store = new SnapshotStore(dir, 4000);
    const html = 'x'.repeat(1700);
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        store.save({
          url: `https://example.com/${i}`,
          requestedUrl: `https://example.com/${i}`,
          status: 200,
          engine: 'fetch',
          qualityScore: 10,
          html,
          markdown: 'text',
        }),
      ),
    );
    const saved = results.filter((meta) => meta !== null);
    expect(saved.length).toBe(2);
    expect(store.bytesUsed).toBeLessThanOrEqual(4000);
    expect((await store.list()).length).toBe(2);
  });

  it('round-trips a stored snapshot', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pageglean-snaprt-'));
    const store = new SnapshotStore(dir, 1_000_000);
    const saved = await store.save({
      url: 'https://example.com/a',
      requestedUrl: 'https://example.com/a',
      status: 200,
      engine: 'fetch',
      qualityScore: 42,
      html: '<html><body>A</body></html>',
      markdown: 'A',
    });
    expect(saved).not.toBeNull();
    const back = await store.get((saved as NonNullable<typeof saved>).id);
    expect(back?.meta.url).toBe('https://example.com/a');
    expect(back?.html).toContain('<body>A</body>');
    expect(back?.markdown).toBe('A');
    // A traversal-shaped ID never reaches the filesystem.
    expect(await store.get('../../etc/passwd')).toBeNull();
  });
});
