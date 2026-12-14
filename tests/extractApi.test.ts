import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

const execFileAsync = promisify(execFile);
const RENDERER_PYTHON = process.env.PAGEGLEAN_RENDERER_PYTHON ?? 'python3';

const productSchema = {
  type: 'object',
  fields: {
    name: { type: 'string' },
    price: { type: 'number' },
    inStock: { type: 'boolean' },
    rating: { type: 'number' },
    weight: { type: 'number' },
    material: { type: 'string' },
    colours: { type: 'array', items: { type: 'string' } },
    sku: { type: 'string' },
    warranty: { type: 'string' },
  },
};

let fixtures: FixtureServer;
let app: RunningApp;
let dataDir: string;
let browserReady = false;

async function getJson(baseUrl: string, pathName: string): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${pathName}`);
  return { status: response.status, json: await response.json() };
}

beforeAll(async () => {
  fixtures = await startFixtureServer();
  dataDir = await mkdtemp(path.join(tmpdir(), 'pageglean-extract-'));
  app = await listenApp(
    testConfig({ allowPrivateAddresses: true, dataDir, rendererPython: RENDERER_PYTHON }),
  );
  try {
    await execFileAsync(RENDERER_PYTHON, ['-c', 'import playwright'], { timeout: 15000 });
    browserReady = true;
  } catch {
    browserReady = false;
  }
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
  await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('POST /api/extract', () => {
  it('extracts the product fixture with per-field sources', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      schema: productSchema,
    });
    expect(status).toBe(200);
    expect(json.data.name).toBe('Trail Boots');
    expect(json.data.price).toBe(129.95);
    expect(json.data.inStock).toBe(true);
    expect(json.data.rating).toBe(4.5);
    expect(json.data.weight).toBe(1.2);
    expect(json.data.material).toBe('Full-grain leather');
    expect(json.data.colours).toEqual(['Brown', 'Black', 'Sand']);
    expect(json.data.sku).toBe('TB-2041');
    expect(json.data.warranty).toBeNull();
    expect(json.missing).toContain('warranty');
    expect(json.fieldSources.price).toBe('json-ld');
    expect(json.fieldSources.rating).toBe('microdata');
    expect(json.fieldSources.weight).toBe('table');
    expect(typeof json.qualityScore).toBe('number');
    expect(json.recipeUsed).toBe(false);
    expect(json.recipeHealed).toEqual([]);
    expect(typeof json.snapshotId).toBe('string');
  });

  it('refuses a request with both a url and a snapshotId', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      snapshotId: '00000000-0000-0000-0000-000000000000',
      schema: productSchema,
    });
    expect(status).toBe(400);
    expect(json.error.message).toContain('exactly one of url');
  });

  it('refuses a schema outside the subset', async () => {
    const { status } = await postJson(app.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      schema: { type: 'object', fields: { when: { type: 'date' } } },
    });
    expect(status).toBe(400);
  });

  it('adds citation sources when the citations format is asked for', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      schema: productSchema,
      format: 'citations',
    });
    expect(status).toBe(200);
    expect(json.sources).toHaveLength(1);
    expect(json.sources[0].url).toBe(`${fixtures.baseUrl}/product`);
    expect(json.citations.price).toEqual([1]);
    expect(json.citations.warranty).toBeUndefined();
  });

  it('verifies values against the rendered page when asked', async (context) => {
    if (!browserReady) {
      context.skip();
      return;
    }
    const { status, json } = await postJson(app.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      schema: {
        type: 'object',
        fields: {
          name: { type: 'string' },
          description: { type: 'string' },
        },
      },
      verifyVisually: true,
    });
    expect(status).toBe(200);
    // The name is printed on the page; the meta description is not.
    expect(json.verified.name).toBe(true);
    expect(json.verified.description).toBe(false);
  });
});

describe('extraction from snapshots', () => {
  it('extracts from a stored snapshot after the site is gone', async () => {
    // A dedicated fixture and app, so the fixture can be shut down
    // before the extraction runs: any network fetch would fail, which
    // is what proves the snapshot path fetches nothing.
    const ownFixtures = await startFixtureServer();
    const ownDir = await mkdtemp(path.join(tmpdir(), 'pageglean-extract-offline-'));
    const ownApp = await listenApp(
      testConfig({ allowPrivateAddresses: true, dataDir: ownDir }),
    );
    try {
      const scrape = await postJson(ownApp.baseUrl, '/api/scrape', {
        url: `${ownFixtures.baseUrl}/product`,
      });
      expect(scrape.status).toBe(200);
      const snapshotId = scrape.json.snapshotId as string;
      expect(typeof snapshotId).toBe('string');

      await ownFixtures.close();

      const extracted = await postJson(ownApp.baseUrl, '/api/extract', {
        snapshotId,
        schema: productSchema,
      });
      expect(extracted.status).toBe(200);
      expect(extracted.json.data.price).toBe(129.95);
      expect(extracted.json.snapshotId).toBe(snapshotId);

      const alias = await postJson(ownApp.baseUrl, `/api/snapshots/${snapshotId}/reextract`, {
        schema: productSchema,
      });
      expect(alias.status).toBe(200);
      expect(alias.json.data.sku).toBe('TB-2041');
    } finally {
      await ownApp.close();
      await rm(ownDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('answers 404 for an unknown snapshot', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/extract', {
      snapshotId: '00000000-0000-0000-0000-000000000000',
      schema: productSchema,
    });
    expect(status).toBe(404);
    expect(json.error.code).toBe('SNAPSHOT_NOT_FOUND');
  });
});

describe('POST /api/compare', () => {
  it('lines one schema up across two pages, with a failed page as a null column', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/compare', {
      urls: [
        `${fixtures.baseUrl}/product`,
        `${fixtures.baseUrl}/table`,
        'http://127.0.0.1:1/unreachable',
      ],
      schema: { type: 'object', fields: { title: { type: 'string' } } },
    });
    expect(status).toBe(200);
    expect(json.sources).toHaveLength(3);
    expect(json.sources[0].qualityScore).toBeGreaterThan(0);
    expect(json.sources[2].error).toBeDefined();
    const titleRow = json.rows.find((row: any) => row.field === 'title');
    expect(titleRow.values[0]).toBe('Trail Boots at North Peak Supply');
    expect(titleRow.values[1]).toBe('Planets Compared');
    expect(titleRow.values[2]).toBeNull();
    expect(titleRow.fieldSources[0]).toBe('meta');
  });

  it('refuses a comparison of one page', async () => {
    const { status } = await postJson(app.baseUrl, '/api/compare', {
      urls: [`${fixtures.baseUrl}/product`],
      schema: { type: 'object', fields: { title: { type: 'string' } } },
    });
    expect(status).toBe(400);
  });
});

describe('recipes through the API', () => {
  const host = (): string => new URL(fixtures.baseUrl).host;

  it('saves, lists, reads and deletes a recipe', async () => {
    const saved = await postJson(app.baseUrl, '/api/recipes', {
      url: `${fixtures.baseUrl}/product`,
      fields: { sku: 'span.sku' },
    });
    expect(saved.status).toBe(201);
    expect(saved.json.recipe.host).toBe(host());

    const list = await getJson(app.baseUrl, '/api/recipes');
    expect(list.json.count).toBeGreaterThanOrEqual(1);

    const read = await getJson(app.baseUrl, `/api/recipes/${encodeURIComponent(host())}`);
    expect(read.status).toBe(200);
    expect(read.json.recipe.fields.sku).toBe('span.sku');

    const removed = await fetch(`${app.baseUrl}/api/recipes/${encodeURIComponent(host())}`, {
      method: 'DELETE',
    });
    expect(removed.status).toBe(200);

    const gone = await getJson(app.baseUrl, `/api/recipes/${encodeURIComponent(host())}`);
    expect(gone.status).toBe(404);
  });

  it('refuses a recipe with an invalid selector', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/recipes', {
      url: `${fixtures.baseUrl}/product`,
      fields: { sku: 'span[' },
    });
    expect(status).toBe(400);
    expect(json.error.message).toContain('not valid CSS');
  });

  it('uses a saved recipe, then heals it when the page changes', async () => {
    const saved = await postJson(app.baseUrl, '/api/recipes', {
      url: `${fixtures.baseUrl}/product`,
      fields: { sku: 'span.sku' },
    });
    expect(saved.status).toBe(201);

    const first = await postJson(app.baseUrl, '/api/extract', {
      url: `${fixtures.baseUrl}/product`,
      schema: productSchema,
    });
    expect(first.json.data.sku).toBe('TB-2041');
    expect(first.json.fieldSources.sku).toBe('recipe');
    expect(first.json.recipeUsed).toBe(true);

    fixtures.setProductVersion(2);
    try {
      const healed = await postJson(app.baseUrl, '/api/extract', {
        url: `${fixtures.baseUrl}/product`,
        schema: productSchema,
      });
      expect(healed.json.data.sku).toBe('TB-2041');
      expect(healed.json.fieldSources.sku).toBe('text');
      expect(healed.json.recipeHealed).toContain('sku');

      const recipe = await getJson(app.baseUrl, `/api/recipes/${encodeURIComponent(host())}`);
      expect(recipe.json.recipe.healedCount).toBe(1);
      expect(recipe.json.recipe.fields.sku).not.toBe('span.sku');

      // The healed selector works on the changed page, so the next
      // extraction is a recipe extraction again.
      const again = await postJson(app.baseUrl, '/api/extract', {
        url: `${fixtures.baseUrl}/product`,
        schema: productSchema,
      });
      expect(again.json.fieldSources.sku).toBe('recipe');
    } finally {
      fixtures.setProductVersion(1);
      await fetch(`${app.baseUrl}/api/recipes/${encodeURIComponent(host())}`, {
        method: 'DELETE',
      });
    }
  });

  it('derives a recipe from a snapshot extraction', async () => {
    const scrape = await postJson(app.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/product`,
    });
    const snapshotId = scrape.json.snapshotId as string;
    const derived = await postJson(app.baseUrl, '/api/recipes', {
      derive: { snapshotId, schema: productSchema },
    });
    expect(derived.status).toBe(201);
    expect(derived.json.recipe.host).toBe(host());
    expect(derived.json.recipe.fields.sku).toBe('span.sku');
    await fetch(`${app.baseUrl}/api/recipes/${encodeURIComponent(host())}`, {
      method: 'DELETE',
    });
  });
});
