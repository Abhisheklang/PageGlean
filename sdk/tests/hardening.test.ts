import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PageGlean, PageGleanError } from '../src/index.js';
import { startFixtureServer, type FixtureServer } from '../../tests/fixtureServer.js';
import { listenApp, testConfig, type RunningApp } from '../../tests/helpers.js';

// Hostile cases: bad credentials, dead servers, slow servers and bad
// arguments must come back as PageGleanError with a usable code and
// message, never as a raw throw from inside fetch.

const ADMIN = 'hardening-admin-token';

let fixtures: FixtureServer;
let app: RunningApp;
let client: PageGlean;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-sdk-hardening-')),
      adminToken: ADMIN,
      searchBaseUrl: `${fixtures.baseUrl}/bing-search`,
    }),
  );
  client = new PageGlean({ baseUrl: app.baseUrl, adminToken: ADMIN });
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('hostile cases', () => {
  it('rejects a wrong API key with the server error, typed', async () => {
    const bad = new PageGlean({ baseUrl: app.baseUrl, apiKey: 'pg-this-key-does-not-exist' });
    const failure = await bad.scrape(`${fixtures.baseUrl}/article`).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PageGleanError);
    const error = failure as PageGleanError;
    expect(error.status).toBe(401);
    expect(error.code).not.toBe('');
    expect(error.message).not.toBe('');
  });

  it('reports an unreachable server as a NETWORK error', async () => {
    const port = await closedPort();
    const dead = new PageGlean({ baseUrl: `http://127.0.0.1:${port}` });
    const failure = await dead.health().catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PageGleanError);
    const error = failure as PageGleanError;
    expect(error.code).toBe('NETWORK');
    expect(error.status).toBe(0);
  });

  it('gives up on a request that passes the timeout, as a TIMEOUT error', async () => {
    const hangingFetch = ((_url: unknown, init?: { signal?: AbortSignal }) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted.', 'AbortError')),
        );
      })) as unknown as typeof fetch;
    const impatient = new PageGlean({
      baseUrl: app.baseUrl,
      fetchFn: hangingFetch,
      timeoutMs: 25,
    });
    const failure = await impatient.health().catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PageGleanError);
    expect((failure as PageGleanError).code).toBe('TIMEOUT');
  });

  it('rejects a malformed URL argument with the server 400, typed', async () => {
    const failure = await client.scrape('not a url').catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PageGleanError);
    expect((failure as PageGleanError).status).toBe(400);
  });

  it('rejects an empty URL argument with the server 400, typed', async () => {
    const failure = await client.scrape('').catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PageGleanError);
    expect((failure as PageGleanError).status).toBe(400);
  });

  it('previews a page for picking, with scripts stripped', async () => {
    const preview = await client.pickPreview(`${fixtures.baseUrl}/article`);
    expect(preview.title).toContain('Gardens of the North');
    expect(preview.html).toContain('northern garden');
    expect(preview.html.toLowerCase()).not.toContain('<script');
    expect(preview.finalUrl).toBe(`${fixtures.baseUrl}/article`);
  });
});
