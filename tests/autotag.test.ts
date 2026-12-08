import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tagsForPage } from '../src/crawl/tags.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { jobResults, listenApp, postJson, testConfig, waitForJob, type RunningApp } from './helpers.js';

// Auto-tagging: the deterministic tagger's unit behaviour, and a
// crawl with autoTag on, whose pages and snapshot metadata both carry
// the tags.

const GARDEN_MARKDOWN = `# Northern Gardens

## Planting in cold climates

Planting in a northern garden starts later than the seed packets suggest. The northern garden rewards patience: hardy greens first, roots next, and the tender crops held back until June. Gardeners who plant by the calendar of the place itself lose fewer seedlings to the late frosts that visit northern valleys.

The 404 page and the 404 log mention 404 often.`;

describe('tagsForPage', () => {
  it('weighs title, headings and opening text, and keeps the top five', () => {
    // Heading lines are part of the opening text too, so a heading
    // word scores its heading weight plus one: northern scores 7
    // (title 3, heading line in the opening text 1, three mentions),
    // gardens and planting 4, climates and cold 3.
    expect(tagsForPage('Northern Gardens', GARDEN_MARKDOWN)).toEqual([
      'northern',
      'gardens',
      'planting',
      'climates',
      'cold',
    ]);
  });

  it('never tags stopwords or pure numbers', () => {
    const tags = tagsForPage('Northern Gardens', GARDEN_MARKDOWN);
    expect(tags).not.toContain('the');
    expect(tags).not.toContain('404');
  });

  it('is deterministic: the same page always gets the same tags', () => {
    expect(tagsForPage('Northern Gardens', GARDEN_MARKDOWN)).toEqual(
      tagsForPage('Northern Gardens', GARDEN_MARKDOWN),
    );
  });

  it('returns no tags for a page with nothing repeated', () => {
    expect(tagsForPage(null, 'One short line about nothing much.')).toEqual([]);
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
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-autotag-')),
    }),
  );
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('crawl autoTag', () => {
  it('tags the crawl results and the snapshot metadata the same way', async () => {
    const started = await postJson(app.baseUrl, '/api/crawl', {
      url: `${fixtures.baseUrl}/site/`,
      maxPages: 2,
      maxDepth: 1,
      autoTag: true,
    });
    expect(started.status).toBe(202);
    const summary = await waitForJob(app.baseUrl, 'crawl', started.json.id);
    expect(summary.status).toBe('done');
    const results = await jobResults(app.baseUrl, 'crawl', started.json.id);
    expect(results.pages).toHaveLength(2);
    const home = results.pages[0];
    expect(home.tags).toContain('fixture');
    expect(home.tags).toContain('graph');
    expect(home.tags.length).toBeLessThanOrEqual(5);
    for (const page of results.pages) {
      expect(Array.isArray(page.tags)).toBe(true);
      expect(page.tags.length).toBeGreaterThanOrEqual(1);
    }

    const snapshotResponse = await fetch(`${app.baseUrl}/api/snapshots/${home.snapshotId}`);
    expect(snapshotResponse.status).toBe(200);
    const snapshot = (await snapshotResponse.json()) as { tags?: string[] };
    expect(snapshot.tags).toEqual(home.tags);
  });

  it('leaves pages untagged when autoTag is off', async () => {
    const started = await postJson(app.baseUrl, '/api/crawl', {
      url: `${fixtures.baseUrl}/site/`,
      maxPages: 1,
      maxDepth: 0,
    });
    const summary = await waitForJob(app.baseUrl, 'crawl', started.json.id);
    expect(summary.status).toBe('done');
    const results = await jobResults(app.baseUrl, 'crawl', started.json.id);
    expect(results.pages[0].tags).toBeUndefined();
  });
});
