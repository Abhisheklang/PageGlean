import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PageGlean } from '../src/index.js';
import { startFixtureServer, type FixtureServer } from '../../tests/fixtureServer.js';
import { listenApp, testConfig, type RunningApp } from '../../tests/helpers.js';

// Coverage: every operation in the OpenAPI document the running app
// serves must have a method on the client. The mapping below is the
// contract; if the API grows an operation, this test fails until the
// SDK grows the matching method.

const METHOD_FOR_OPERATION: Record<string, string> = {
  'GET /health': 'health',
  'GET /metrics': 'metrics',
  'GET /read/{splat}': 'read',
  'GET /api/openapi.json': 'openapi',
  'GET /api/config/summary': 'configSummary',
  'GET /api/jobs': 'jobs',
  'POST /api/scrape': 'scrape',
  'POST /api/extract': 'extract',
  'POST /api/pick/preview': 'pickPreview',
  'POST /api/compare': 'compare',
  'POST /api/infer-schema': 'inferSchema',
  'POST /api/ask': 'ask',
  'POST /api/entities': 'entities',
  'POST /api/map': 'map',
  'POST /api/search': 'search',
  'POST /api/parse': 'parse',
  'POST /api/crawl': 'startCrawl',
  'GET /api/crawl/{id}': 'getCrawl',
  'GET /api/crawl/{id}/results': 'crawlResults',
  'GET /api/crawl/{id}/stream': 'streamCrawl',
  'DELETE /api/crawl/{id}': 'cancelCrawl',
  'POST /api/crawl/{id}/pause': 'pauseCrawl',
  'POST /api/crawl/{id}/resume': 'resumeCrawl',
  'GET /api/crawl/{id}/script': 'crawlScript',
  'POST /api/batch': 'startBatch',
  'GET /api/batch/{id}': 'getBatch',
  'GET /api/batch/{id}/results': 'batchResults',
  'GET /api/batch/{id}/stream': 'streamBatch',
  'DELETE /api/batch/{id}': 'cancelBatch',
  'POST /api/batch/{id}/pause': 'pauseBatch',
  'POST /api/batch/{id}/resume': 'resumeBatch',
  'POST /api/speech': 'speech',
  'POST /api/browser/capture': 'browserCapture',
  'POST /api/browser/profiles': 'createBrowserProfile',
  'GET /api/browser/profiles': 'listBrowserProfiles',
  'GET /api/browser/profiles/{id}': 'getBrowserProfile',
  'DELETE /api/browser/profiles/{id}': 'deleteBrowserProfile',
  'GET /api/snapshots': 'listSnapshots',
  'GET /api/snapshots/{id}': 'getSnapshot',
  'GET /api/snapshots/{id}/html': 'getSnapshotHtml',
  'POST /api/snapshots/{id}/reextract': 'reextractSnapshot',
  'POST /api/recipes': 'saveRecipe',
  'GET /api/recipes': 'listRecipes',
  'GET /api/recipes/{host}': 'getRecipe',
  'DELETE /api/recipes/{host}': 'deleteRecipe',
  'POST /api/export/quarry': 'exportToQuarry',
  'POST /api/monitors': 'createMonitor',
  'GET /api/monitors': 'listMonitors',
  'GET /api/monitors/{id}': 'getMonitor',
  'GET /api/monitors/{id}/changes': 'listMonitorChanges',
  'POST /api/monitors/{id}/check': 'checkMonitor',
  'DELETE /api/monitors/{id}': 'deleteMonitor',
  'POST /api/schedules': 'createSchedule',
  'GET /api/schedules': 'listSchedules',
  'GET /api/schedules/{id}': 'getSchedule',
  'POST /api/schedules/{id}/run': 'runSchedule',
  'DELETE /api/schedules/{id}': 'deleteSchedule',
  'POST /api/keys': 'createKey',
  'GET /api/keys': 'listKeys',
  'GET /api/keys/{id}/usage': 'keyUsage',
  'POST /api/keys/{id}/revoke': 'revokeKey',
  'POST /api/keys/{id}/rotate': 'rotateKey',
  'POST /api/admin/session': 'createAdminSession',
  'GET /api/admin/session': 'getAdminSession',
  'DELETE /api/admin/session': 'deleteAdminSession',
};

let fixtures: FixtureServer;
let app: RunningApp;
let client: PageGlean;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-sdk-coverage-')),
      adminToken: 'coverage-admin-token',
      searchBaseUrl: `${fixtures.baseUrl}/bing-search`,
    }),
  );
  client = new PageGlean({ baseUrl: app.baseUrl });
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('OpenAPI coverage', () => {
  it('maps every operation in the served spec to a client method', async () => {
    const spec = (await client.openapi()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    const operations: string[] = [];
    for (const [pathName, byMethod] of Object.entries(spec.paths)) {
      for (const method of Object.keys(byMethod)) {
        operations.push(`${method.toUpperCase()} ${pathName}`);
      }
    }
    expect(operations.length).toBe(65);
    const clientShape = client as unknown as Record<string, unknown>;
    for (const operation of operations) {
      const methodName = METHOD_FOR_OPERATION[operation];
      expect(methodName, `no SDK method mapped for ${operation}`).toBeDefined();
      expect(typeof clientShape[methodName as string], `${operation} -> ${methodName}`).toBe(
        'function',
      );
    }
    // And the mapping itself carries no stale entries.
    expect(Object.keys(METHOD_FOR_OPERATION).length).toBe(65);
  });
});
