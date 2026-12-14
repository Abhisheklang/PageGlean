import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { extractContent } from '../src/clean/convert.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';

interface RunningApp {
  server: Server;
  baseUrl: string;
}

async function startApp(config: AppConfig): Promise<RunningApp> {
  const app = createApp(config);
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

async function stopApp(running: RunningApp): Promise<void> {
  await new Promise<void>((resolve) => running.server.close(() => resolve()));
}

function post(baseUrl: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/api/scrape`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const EXPECTED_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'require-corp',
  'cross-origin-resource-policy': 'same-origin',
  'x-permitted-cross-domain-policies': 'none',
  'x-xss-protection': '0',
  'strict-transport-security': 'max-age=63072000; includeSubDomains',
};

function expectSecurityHeaders(response: Response): void {
  for (const [name, value] of Object.entries(EXPECTED_HEADERS)) {
    expect(response.headers.get(name), name).toBe(value);
  }
  expect(response.headers.get('permissions-policy')).toContain('camera=()');
  expect(response.headers.get('x-powered-by')).toBeNull();
}

let fixture: FixtureServer;
let strictApp: RunningApp;

beforeAll(async () => {
  fixture = await startFixtureServer();
  strictApp = await startApp({ ...loadConfig({}), allowPrivateAddresses: false, hostMinIntervalMs: 0 });
});

afterAll(async () => {
  await stopApp(strictApp);
  await fixture.close();
});

describe('security headers', () => {
  it('sets the full header set on the playground page', async () => {
    const response = await fetch(`${strictApp.baseUrl}/`);
    expect(response.status).toBe(200);
    expectSecurityHeaders(response);
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(response.headers.get('cache-control')).toContain('no-store');
  });

  it('sets the deny-all policy on health and API responses', async () => {
    const health = await fetch(`${strictApp.baseUrl}/health`);
    expectSecurityHeaders(health);
    expect(health.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(health.headers.get('cache-control')).toContain('no-store');

    const error = await post(strictApp.baseUrl, { url: 'http://127.0.0.1/' });
    expect(error.status).toBe(400);
    expectSecurityHeaders(error);
    expect(error.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
  });

  it('sets headers on static assets and on the JSON 404', async () => {
    const asset = await fetch(`${strictApp.baseUrl}/styles.css`);
    expect(asset.status).toBe(200);
    expectSecurityHeaders(asset);

    const missing = await fetch(`${strictApp.baseUrl}/no-such-route`);
    expect(missing.status).toBe(404);
    expectSecurityHeaders(missing);
    const json = (await missing.json()) as { error: { code: string; requestId: string } };
    expect(json.error.code).toBe('NOT_FOUND');
    expect(json.error.requestId).toBeTruthy();
  });

  it('sends no CORS allowance', async () => {
    const response = await fetch(`${strictApp.baseUrl}/api/scrape`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ url: 'http://127.0.0.1/' }),
    });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('methods and body handling', () => {
  it('answers 405 with an Allow header for the wrong method', async () => {
    const get = await fetch(`${strictApp.baseUrl}/api/scrape`);
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
    const json = (await get.json()) as { error: { code: string } };
    expect(json.error.code).toBe('METHOD_NOT_ALLOWED');

    const postHealth = await fetch(`${strictApp.baseUrl}/health`, { method: 'POST' });
    expect(postHealth.status).toBe(405);
    expect(postHealth.headers.get('allow')).toBe('GET');
  });

  it('answers 413, not 500, for a body over 32 KB', async () => {
    const body = JSON.stringify({ url: `https://example.com/${'a'.repeat(40 * 1024)}` });
    const response = await post(strictApp.baseUrl, body);
    expect(response.status).toBe(413);
    const json = (await response.json()) as { error: { code: string; message: string } };
    expect(json.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(json.error.message).not.toContain('request entity too large');
  });

  it('accepts a body under the limit and reaches validation', async () => {
    const response = await post(strictApp.baseUrl, { url: 'https://example.com/short' });
    // The scrape itself may fail at the network layer in this sandbox;
    // what matters is that the request was not refused for its size.
    expect(response.status).not.toBe(413);
  });

  it('rejects unknown fields instead of ignoring them', async () => {
    const response = await post(strictApp.baseUrl, {
      url: 'http://127.0.0.1:9/',
      allowPrivateAddresses: true,
      allowPrivate: true,
    });
    expect(response.status).toBe(400);
    const json = (await response.json()) as { error: { code: string; message: string } };
    expect(json.error.code).toBe('INVALID_REQUEST');
    expect(json.error.message).toContain('not part of this API');
  });

  it('does not let a prototype pollution attempt through or pollute anything', async () => {
    const response = await post(
      strictApp.baseUrl,
      '{"url":"http://127.0.0.1:9/","__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}}}',
    );
    expect(response.status).toBe(400);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('includes a request ID in error bodies that matches the header', async () => {
    const response = await post(strictApp.baseUrl, { url: 'http://127.0.0.1/' });
    const json = (await response.json()) as { error: { requestId: string } };
    expect(json.error.requestId).toBeTruthy();
    expect(response.headers.get('x-request-id')).toBe(json.error.requestId);
  });

  it('answers 400, not 500, for a malformed percent escape in a path parameter', async () => {
    for (const path of ['/api/snapshots/%ZZ', '/api/crawl/%', '/api/monitors/%e0%a4%a', '/api/keys/%ZZ/usage']) {
      const response = await fetch(`${strictApp.baseUrl}${path}`);
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text).not.toContain('Failed to decode');
      const json = JSON.parse(text) as { error: { code: string } };
      expect(json.error.code).toBe('INVALID_REQUEST');
    }
  });

  it('keeps blocked errors generic: no resolved address, no internal detail', async () => {
    const response = await post(strictApp.baseUrl, { url: 'http://localhost/' });
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).not.toContain('::1');
    expect(text).not.toContain('127.0.0.1');
  });
});

describe('inbound limits', () => {
  it('rate limits one source address with a 429 and Retry-After', async () => {
    const app = await startApp({
      ...loadConfig({}),
      allowPrivateAddresses: false,
      hostMinIntervalMs: 0,
      rateLimitMax: 3,
      rateLimitWindowMs: 60_000,
    });
    try {
      const statuses: number[] = [];
      let last: Response | undefined;
      for (let i = 0; i < 5; i++) {
        last = await post(app.baseUrl, { url: 'http://127.0.0.1/' });
        statuses.push(last.status);
      }
      expect(statuses.slice(0, 3)).toEqual([400, 400, 400]);
      expect(statuses[3]).toBe(429);
      expect(Number(last?.headers.get('retry-after'))).toBeGreaterThan(0);
      const json = (await last!.json()) as { error: { code: string } };
      expect(json.error.code).toBe('RATE_LIMITED');
    } finally {
      await stopApp(app);
    }
  });

  it('caps concurrent scrapes and answers 429 past the cap when the queue is off', async () => {
    const app = await startApp({
      ...loadConfig({}),
      allowPrivateAddresses: true,
      hostMinIntervalMs: 0,
      maxConcurrentScrapes: 2,
      maxQueuedScrapes: 0,
      rateLimitMax: 1000,
      fetchTimeoutMs: 10000,
    });
    try {
      const before = fixture.stats.slowMaxConcurrent;
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          post(app.baseUrl, { url: `${fixture.baseUrl}/slow?ms=1200` }),
        ),
      );
      const statuses = results.map((r) => r.status);
      // Exactly the cap may run at once; the rest are refused with 429
      // while the first two are still in flight.
      expect(statuses.filter((s) => s === 200)).toHaveLength(2);
      expect(statuses.filter((s) => s === 429)).toHaveLength(4);
      expect(fixture.stats.slowMaxConcurrent).toBeLessThanOrEqual(Math.max(2, before));
    } finally {
      await stopApp(app);
    }
  });

  it('queues scrapes past the cap instead of refusing them', async () => {
    const app = await startApp({
      ...loadConfig({}),
      allowPrivateAddresses: true,
      hostMinIntervalMs: 0,
      maxConcurrentScrapes: 2,
      maxQueuedScrapes: 4,
      rateLimitMax: 1000,
      fetchTimeoutMs: 10000,
    });
    try {
      const before = fixture.stats.slowMaxConcurrent;
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          post(app.baseUrl, { url: `${fixture.baseUrl}/slow?ms=600` }),
        ),
      );
      // Two run at once and four wait in line; all six finish, and
      // the fixture never saw more than the cap at the same time.
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
      expect(fixture.stats.slowMaxConcurrent).toBeLessThanOrEqual(Math.max(2, before));
    } finally {
      await stopApp(app);
    }
  });
});

describe('hostile page content', () => {
  it('does not act on an XXE doctype in fetched HTML', () => {
    const html = `<?xml version="1.0"?><!DOCTYPE page [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
      <html><head><title>&xxe;</title></head>
      <body><main><article><h1>Hostile fixture</h1>
      <p>${'Some body text for the extractor to chew on. '.repeat(10)}</p>
      </article></main></body></html>`;
    const result = extractContent(html, 'http://fixture.local/hostile');
    expect(result.title ?? '').not.toContain('root:');
    expect(result.markdown).not.toContain('root:');
    expect(result.markdown).toContain('Hostile fixture');
  });
});
