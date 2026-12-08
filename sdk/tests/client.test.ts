import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PageGlean, PageGleanError } from '../src/index.js';
import { startFixtureServer, type FixtureServer } from '../../tests/fixtureServer.js';
import { listenApp, testConfig, type RunningApp } from '../../tests/helpers.js';

// The SDK against a real app backed by the fixture server: every
// method group is exercised over HTTP, the same way a user of the
// package would call it. Nothing here mocks the server.

const ADMIN = 'sdk-test-admin-token';

let fixtures: FixtureServer;
let app: RunningApp;
let client: PageGlean;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-sdk-')),
      adminToken: ADMIN,
      searchBaseUrl: `${fixtures.baseUrl}/bing-search`,
    }),
  );
  client = new PageGlean({ baseUrl: app.baseUrl, adminToken: ADMIN, pollDelayMs: 10 });
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('the PageGlean SDK', () => {
  it('reads health and the OpenAPI document', async () => {
    expect(await client.health()).toEqual({ ok: true });
    const spec = await client.openapi();
    expect((spec as { openapi: string }).openapi).toBe('3.1.0');
    expect(Object.keys((spec as { paths: object }).paths)).toContain('/api/scrape');
  });

  it('scrapes a page into markdown', async () => {
    const result = await client.scrape(`${fixtures.baseUrl}/article`);
    expect(result.title).toContain('Gardens of the North');
    expect(result.markdown).toContain('northern garden');
    expect(result.engine).toBe('fetch');
  });

  it('extracts, and infers a schema that extracts the known values', async () => {
    const inferred = await client.inferSchema({ url: `${fixtures.baseUrl}/product` });
    expect(inferred.schemaSource).toBe('deterministic');
    const extracted = await client.extract({
      url: `${fixtures.baseUrl}/product`,
      schema: inferred.schema,
    });
    expect(extracted.data.name).toBe('Trail Boots');
    expect((extracted.data.offers as { price: number }).price).toBe(129.95);

    const byFields = await client.extract({
      url: `${fixtures.baseUrl}/product`,
      fields: ['the price', 'the rating'],
    });
    expect(byFields.schemaSource).toBe('deterministic');
    expect(byFields.data.price).toBe(129.95);
    expect(byFields.data.rating).toBe(4.5);
  });

  it('asks over snapshots and cleans up entities', async () => {
    const gardens = await client.scrape(`${fixtures.baseUrl}/goal/gardens`);
    const office = await client.scrape(`${fixtures.baseUrl}/goal/office`);
    const answer = await client.ask({
      question: 'What planting advice is given for northern gardens?',
      snapshotIds: [gardens.snapshotId as string, office.snapshotId as string],
    });
    expect(answer.answerSource).toBe('extractive');
    expect(answer.passages[0]?.url).toBe(`${fixtures.baseUrl}/goal/gardens`);

    const entities = await client.entities({
      extractions: [
        { url: 'http://a.example/p1', data: { brand: 'North Peak Supply' } },
        { url: 'http://b.example/p2', data: { brand: 'North Peak Supply Ltd' } },
      ],
    });
    expect(entities.fields.brand).toHaveLength(1);
    expect(entities.fields.brand?.[0]?.count).toBe(2);
  });

  it('crawls with polling, streams a crawl, batches and maps', async () => {
    const started = await client.startCrawl(`${fixtures.baseUrl}/site/`, {
      maxPages: 1,
      maxDepth: 0,
    });
    const results = await client.waitForCrawl(started.id);
    expect(results.pages).toHaveLength(1);
    expect(results.pages[0]?.title).toBe('Fixture Site Home');

    const events: string[] = [];
    for await (const event of client.streamCrawl(started.id)) events.push(event.type);
    expect(events).toContain('summary');

    const batch = await client.startBatch([`${fixtures.baseUrl}/article`]);
    const batchResults = await client.waitForBatch(batch.id);
    expect(batchResults.pages).toHaveLength(1);

    const mapped = await client.map(`${fixtures.baseUrl}/site/`, 3);
    expect(mapped.urls).toHaveLength(3);
  });

  it('searches and parses an uploaded file', async () => {
    const found = await client.search('fixture gardens', 1);
    expect(found.results).toHaveLength(1);
    expect(found.results[0]?.markdown).toContain('Gardens of the North');

    const parsed = await client.parse(new TextEncoder().encode('A short note about boots.'), {
      filename: 'note.txt',
      contentType: 'text/plain',
    });
    expect(parsed.format).toBe('text');
    expect(parsed.markdown).toContain('boots');
  });

  it('reads snapshots back and re-extracts from one', async () => {
    const scrape = await client.scrape(`${fixtures.baseUrl}/product`);
    const id = scrape.snapshotId as string;
    const list = await client.listSnapshots();
    expect(list.snapshots.map((snapshot) => snapshot.id)).toContain(id);
    const snapshot = await client.getSnapshot(id);
    expect(snapshot.markdown).toContain('Trail Boots');
    expect(await client.getSnapshotHtml(id)).toContain('Trail Boots');
    const again = await client.reextractSnapshot(id, {
      type: 'object',
      fields: { name: { type: 'string' } },
    });
    expect(again.data.name).toBe('Trail Boots');
  });

  it('saves, reads and deletes a recipe', async () => {
    const saved = await client.saveRecipe({ host: 'example.com', fields: { name: 'h1' } });
    expect(saved.recipe.host).toBe('example.com');
    expect((await client.getRecipe('example.com')).recipe.fields.name).toBe('h1');
    expect(await client.deleteRecipe('example.com')).toEqual({ deleted: true, host: 'example.com' });
  });

  it('runs a monitor and a schedule over it', async () => {
    const { monitor } = await client.createMonitor({
      url: `${fixtures.baseUrl}/watched`,
      intervalMs: 60_000,
    });
    const { change } = await client.checkMonitor(monitor.id);
    expect(change.baseline).toBe(true);
    const changes = await client.listMonitorChanges(monitor.id);
    expect(changes.count).toBe(1);

    const { schedule } = await client.createSchedule({
      kind: 'monitor',
      monitorId: monitor.id,
      intervalMs: 60_000,
    });
    const ran = await client.runSchedule(schedule.id);
    expect(ran.schedule.runs).toBe(1);
    expect((await client.getSchedule(schedule.id)).schedule.id).toBe(schedule.id);
    await client.deleteSchedule(schedule.id);
    await client.deleteMonitor(monitor.id);
    expect((await client.listMonitors()).count).toBe(0);
  });

  it('manages keys with the admin token and uses a key as a caller', async () => {
    const created = await client.createKey({ name: 'sdk test key', scopes: ['scrape'] });
    expect(created.secret.startsWith('pg-')).toBe(true);
    const listed = await client.listKeys();
    expect(listed.keys.map((key) => key.id)).toContain(created.key.id);
    expect((await client.keyUsage(created.key.id)).total).toBe(0);

    const rotated = await client.rotateKey(created.key.id);
    const asCaller = new PageGlean({ baseUrl: app.baseUrl, apiKey: rotated.secret });
    const scrape = await asCaller.scrape(`${fixtures.baseUrl}/article`);
    expect(scrape.status).toBe(200);

    const revoked = await client.revokeKey(created.key.id);
    expect(revoked.key.revoked).toBe(true);
    await expect(asCaller.scrape(`${fixtures.baseUrl}/article`)).rejects.toBeInstanceOf(
      PageGleanError,
    );
  });

  it('throws PageGleanError with the server code and message', async () => {
    const failure = await client.scrape('not a url').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PageGleanError);
    const pageGleanError = failure as PageGleanError;
    expect(pageGleanError.status).toBe(400);
    expect(pageGleanError.message).toContain('does not parse as a URL');
    expect(pageGleanError.code).not.toBe('');
  });
});
