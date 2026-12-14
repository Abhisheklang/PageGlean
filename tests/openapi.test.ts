import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { OPERATIONS } from '../src/openapi/spec.js';
import { listenApp, testConfig, type RunningApp } from './helpers.js';

// The OpenAPI document: it must describe every route the app
// registers, so it cannot silently drift. The registered routes are
// read from the running app's own router.

let app: RunningApp;

beforeAll(async () => {
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-openapi-')),
    }),
  );
});

afterAll(async () => {
  await app.close();
});

interface RouterLayer {
  route?: { path: string | string[]; methods: Record<string, boolean> };
}

// Walks the Express router for real routes (layers carrying a
// route). The method-not-allowed guards are registered with app.all
// and carry every method at once, so layers naming more than three
// methods are guards, not routes, and are skipped.
function registeredRoutes(expressApp: unknown): Array<{ method: string; path: string }> {
  const stack = (expressApp as { router?: { stack?: RouterLayer[] } }).router?.stack ?? [];
  const found: Array<{ method: string; path: string }> = [];
  for (const layer of stack) {
    if (!layer.route) continue;
    const methods = Object.keys(layer.route.methods).filter((method) => method !== '_all');
    if (methods.length > 3) continue;
    const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
    for (const routePath of paths) {
      for (const method of methods) {
        found.push({
          method: method.toLowerCase(),
          path: routePath.replace(/:([A-Za-z]+)/g, '{$1}').replace('*splat', '{splat}'),
        });
      }
    }
  }
  return found;
}

describe('GET /api/openapi.json', () => {
  it('serves a valid OpenAPI document', async () => {
    const response = await fetch(`${app.baseUrl}/api/openapi.json`);
    expect(response.status).toBe(200);
    const spec: any = await response.json();
    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.info.title).toBe('PageGlean API');
    expect(spec.paths['/api/scrape'].post).toBeDefined();
    expect(spec.paths['/api/keys'].post).toBeDefined();
    expect(spec.paths['/api/crawl/{id}/stream'].get).toBeDefined();
    expect(spec.components.securitySchemes.PageGleanKey).toBeDefined();
    expect(spec.components.schemas.Error).toBeDefined();
  });

  it('covers every registered route, so the document cannot drift', async () => {
    const response = await fetch(`${app.baseUrl}/api/openapi.json`);
    const spec: any = await response.json();
    const documented = new Set(
      OPERATIONS.map((operation) => `${operation.method} ${operation.path}`),
    );
    // Every operation in the table is actually in the served document.
    for (const operation of OPERATIONS) {
      expect(
        spec.paths[operation.path]?.[operation.method],
        `spec is missing ${operation.method} ${operation.path}`,
      ).toBeDefined();
    }
    // Every real route the app serves is in the table.
    const registered = registeredRoutes(
      createApp(
        testConfig({
          allowPrivateAddresses: true,
          dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-openapi-routes-')),
        }),
      ),
    );
    const missing = registered.filter((route) => !documented.has(`${route.method} ${route.path}`));
    expect(missing).toEqual([]);
  });
});
