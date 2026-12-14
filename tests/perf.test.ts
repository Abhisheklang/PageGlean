import { mkdtempSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { extractContent } from '../src/clean/convert.js';
import { ConcurrencyGate } from '../src/security/inbound.js';
import { listenApp, testConfig, type RunningApp } from './helpers.js';

// The performance pass: a bounded queue at the concurrency gate,
// gzip and cache headers on text responses, a cached OpenAPI
// document, and link anchors collected in the one HTML parse.

describe('ConcurrencyGate queue', () => {
  it('hands a released slot to the longest-waiting caller', async () => {
    const gate = new ConcurrencyGate(1, 2);
    await expect(gate.acquire()).resolves.toBe(true);
    const order: string[] = [];
    const second = gate.acquire().then((ok) => order.push(`second:${ok}`));
    const third = gate.acquire().then((ok) => order.push(`third:${ok}`));
    expect(gate.queued).toBe(2);
    gate.release();
    await second;
    expect(order).toEqual(['second:true']);
    expect(gate.active).toBe(1);
    gate.release();
    await third;
    expect(order).toEqual(['second:true', 'third:true']);
    gate.release();
    expect(gate.active).toBe(0);
  });

  it('refuses at once when the queue is full or switched off', async () => {
    const gate = new ConcurrencyGate(1, 1);
    await gate.acquire();
    const waiting = gate.acquire();
    await expect(gate.acquire()).resolves.toBe(false);
    gate.release();
    await expect(waiting).resolves.toBe(true);
    gate.release();

    const noQueue = new ConcurrencyGate(1, 0);
    await noQueue.acquire();
    await expect(noQueue.acquire()).resolves.toBe(false);
    noQueue.release();
  });

  it('gives up on a queued caller after the wait runs out', async () => {
    vi.useFakeTimers();
    try {
      const gate = new ConcurrencyGate(1, 2);
      await gate.acquire();
      const waiting = gate.acquire();
      vi.advanceTimersByTime(30_000);
      await expect(waiting).resolves.toBe(false);
      expect(gate.queued).toBe(0);
      gate.release();
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a queued caller that goes away while waiting', async () => {
    const gate = new ConcurrencyGate(1, 2);
    await gate.acquire();
    const controller = new AbortController();
    const waiting = gate.acquire(controller.signal);
    expect(gate.queued).toBe(1);
    controller.abort();
    await expect(waiting).resolves.toBe(false);
    expect(gate.queued).toBe(0);
    gate.release();
    expect(gate.active).toBe(0);
  });
});

describe('link anchors from the single parse', () => {
  it('keys anchor text by absolute address, first occurrence winning', () => {
    const html = `<html><body><main>
      <p>${'Readable body text for the extractor. '.repeat(10)}</p>
      <a href="/guide#top">  The   guide </a>
      <a href="/guide">Second mention</a>
      <a href="https://elsewhere.example/x">Elsewhere</a>
      <a href="mailto:someone@example.com">Mail</a>
      </main></body></html>`;
    const result = extractContent(html, 'http://fixture.local/article');
    expect(result.linkAnchors.get('http://fixture.local/guide')).toBe('The guide');
    expect(result.linkAnchors.get('https://elsewhere.example/x')).toBe('Elsewhere');
    expect(result.linkAnchors.size).toBe(2);
    expect(result.links).toEqual([
      'http://fixture.local/guide',
      'https://elsewhere.example/x',
    ]);
  });

  it('stops collecting at the 500 links the result reports', () => {
    const anchors = Array.from(
      { length: 2000 },
      (_, i) => `<a href="/p${i}">Page ${i}</a>`,
    ).join(' ');
    const html = `<html><body><main><p>${'Readable body text. '.repeat(20)}</p>${anchors}</main></body></html>`;
    const result = extractContent(html, 'http://fixture.local/');
    expect(result.links).toHaveLength(500);
    expect(result.linkAnchors.size).toBe(500);
    expect(result.linkAnchors.get('http://fixture.local/p499')).toBe('Page 499');
  });
});

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function rawGet(url: string, headers: Record<string, string> = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    get(url, { headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks),
        }),
      );
    }).on('error', reject);
  });
}

describe('compression and cache headers', () => {
  let app: RunningApp;

  beforeAll(async () => {
    app = await listenApp(
      testConfig({ dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-perf-')) }),
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it('gzips the playground script and gives it a short cache lifetime', async () => {
    const plain = await rawGet(`${app.baseUrl}/app.js`);
    const gzipped = await rawGet(`${app.baseUrl}/app.js`, {
      'accept-encoding': 'gzip',
    });
    expect(plain.status).toBe(200);
    expect(gzipped.headers['content-encoding']).toBe('gzip');
    expect(gzipped.body.length).toBeLessThan(plain.body.length / 2);
    expect(gunzipSync(gzipped.body).equals(plain.body)).toBe(true);
    expect(gzipped.headers['cache-control']).toContain('max-age=300');
    expect(gzipped.headers.etag).toBeTruthy();
  });

  it('keeps the page itself uncached', async () => {
    const page = await rawGet(`${app.baseUrl}/`, { 'accept-encoding': 'gzip' });
    expect(page.status).toBe(200);
    expect(page.headers['cache-control']).toContain('no-store');
  });

  it('serves the OpenAPI document with an ETag and answers 304', async () => {
    const first = await rawGet(`${app.baseUrl}/api/openapi.json`, {
      'accept-encoding': 'gzip',
    });
    expect(first.status).toBe(200);
    expect(first.headers['content-encoding']).toBe('gzip');
    expect(first.headers['cache-control']).toContain('max-age=300');
    const etag = first.headers.etag as string;
    expect(etag).toBeTruthy();
    const spec = JSON.parse(gunzipSync(first.body).toString('utf8')) as {
      openapi: string;
    };
    expect(spec.openapi).toMatch(/^3\./);

    const second = await rawGet(`${app.baseUrl}/api/openapi.json`, {
      'if-none-match': etag,
    });
    expect(second.status).toBe(304);
    expect(second.body.length).toBe(0);
  });

  it('does not compress small answers', async () => {
    const health = await rawGet(`${app.baseUrl}/health`, {
      'accept-encoding': 'gzip',
    });
    expect(health.status).toBe(200);
    expect(health.headers['content-encoding']).toBeUndefined();
  });
});
