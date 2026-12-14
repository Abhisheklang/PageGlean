import { createServer, request as httpRequest, type Server } from 'node:http';
import { connect as netConnect } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, type AppConfig } from '../src/config.js';
import { ScrapeService } from '../src/scrape/service.js';
import { extractContent } from '../src/clean/convert.js';
import { chunkMarkdown, fitMarkdown, shapeOutput } from '../src/clean/shape.js';
import { detectBlock } from '../src/net/blockDetect.js';
import { createApp } from '../src/app.js';
import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...loadConfig({}),
    hostMinIntervalMs: 0,
    minTextChars: 0,
    allowPrivateAddresses: true,
    ...overrides,
  };
}

const PAGE = `<!doctype html><html><head><title>Batch A Page</title>
<meta name="description" content="A page for batch A tests"></head><body>
<nav><a href="/a">Alpha link</a> <a href="/b">Beta link</a></nav>
<main><article>
<h1>Main heading</h1>
<p>${'The garden gate opened onto a long path through the orchard rows. '.repeat(6)}</p>
<p>Read <a href="https://example.com/docs">the docs</a> and see
<img src="/gate.png" alt="the garden gate"> today.</p>
<div id="keep-me"><h2>Kept section</h2><p>${'Kept words that the target selector should return alone. '.repeat(4)}</p></div>
<div class="drop-me"><p>DROPME secret boilerplate text</p></div>
<table><tr><th>Tree</th><th>Count</th></tr><tr><td>Apple</td><td>12</td></tr></table>
<iframe srcdoc="<p>IFRAMEWORDS inside the frame document here</p>"></iframe>
<div id="shadow-host"><template shadowrootmode="open"><p>SHADOWWORDS inside the shadow root here</p></template></div>
</article></main></body></html>`;

let server: Server;
let proxyServer: Server;
let baseUrl = '';
let proxyUrl = '';
let flakyHits = 0;
let pageHits = 0;
let etagHits = 0;
let proxyHits = 0;
let lastEcho: Record<string, string> = {};
let webhookSeen: { authorization?: string; body: string } | null = null;

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture.local');
    if (url.pathname === '/page') {
      pageHits += 1;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(PAGE);
      return;
    }
    if (url.pathname === '/echo') {
      lastEcho = Object.fromEntries(
        Object.entries(req.headers).map(([k, v]) => [k, String(v ?? '')]),
      );
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        `<html><head><title>Echo</title></head><body><main><p>${'Echo page body text for the header tests. '.repeat(8)}</p></main></body></html>`,
      );
      return;
    }
    if (url.pathname === '/redirect-other') {
      const port = new URL(baseUrl).port;
      res.writeHead(302, { location: `http://localhost:${port}/echo` });
      res.end();
      return;
    }
    if (url.pathname === '/flaky') {
      flakyHits += 1;
      if (flakyHits < 3) {
        res.writeHead(429, { 'content-type': 'text/html', 'retry-after': '0' });
        res.end('<html><body><p>slow down</p></body></html>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><head><title>Flaky</title></head><body><main><p>${'Recovered after the rate limit lifted. '.repeat(8)}</p></main></body></html>`);
      return;
    }
    if (url.pathname === '/captcha') {
      res.writeHead(403, { 'content-type': 'text/html' });
      res.end(
        '<html><head><title>Verify</title></head><body><p>Verify you are human</p><div class="g-recaptcha"></div></body></html>',
      );
      return;
    }
    if (url.pathname === '/cloudflare') {
      res.writeHead(403, { 'content-type': 'text/html', 'cf-mitigated': 'challenge' });
      res.end('<html><head><title>Just a moment</title></head><body><p>Checking your browser before accessing the site. Cloudflare</p></body></html>');
      return;
    }
    if (url.pathname === '/etag') {
      etagHits += 1;
      if (req.headers['if-none-match'] === '"v1"') {
        res.writeHead(304, { etag: '"v1"' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html', etag: '"v1"' });
      res.end(`<html><head><title>ETag</title></head><body><main><p>${'A page with a validator for freshness checks. '.repeat(8)}</p></main></body></html>`);
      return;
    }
    if (url.pathname === '/hook') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        webhookSeen = { authorization: req.headers.authorization, body };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<html><body><p>not here</p></body></html>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  baseUrl = `http://127.0.0.1:${address.port}`;

  // A plain forwarding HTTP proxy, so caller-proxy rounds are tested
  // against a real proxy hop rather than a stub.
  proxyServer = createServer((req, res) => {
    proxyHits += 1;
    const target = new URL(req.url ?? '/');
    const forward = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: req.method,
        headers: { ...req.headers, host: target.host },
      },
      (upstream) => {
        res.writeHead(upstream.statusCode ?? 502, upstream.headers);
        upstream.pipe(res);
      },
    );
    forward.on('error', () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(forward);
  });
  // Undici tunnels through proxies with CONNECT, as real proxies
  // expect; answer it by piping to the origin.
  proxyServer.on('connect', (req, socket) => {
    proxyHits += 1;
    const [host, port] = (req.url ?? '').split(':');
    const upstream = netConnect(Number(port), host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const proxyAddress = proxyServer.address();
  if (!proxyAddress || typeof proxyAddress === 'string') throw new Error('no proxy address');
  proxyUrl = `http://127.0.0.1:${proxyAddress.port}`;
});

afterAll(async () => {
  await Promise.all([
    new Promise<void>((resolve) => server.close(() => resolve())),
    new Promise<void>((resolve) => proxyServer.close(() => resolve())),
  ]);
});

describe('caller page controls', () => {
  it('sends allowlisted headers, UA, referer, locale and scoped cookies', async () => {
    const service = new ScrapeService(testConfig());
    const result = await service.scrape(`${baseUrl}/echo`, {
      headers: { 'x-team': 'garden', accept: 'text/html' },
      userAgent: 'BatchA-Test/1.0',
      referer: 'https://example.com/from',
      locale: 'de-DE',
      cookies: [{ name: 'session', value: 'abc123' }],
    });
    expect(result.status).toBe(200);
    expect(lastEcho['x-team']).toBe('garden');
    expect(lastEcho['user-agent']).toBe('BatchA-Test/1.0');
    expect(lastEcho.referer).toBe('https://example.com/from');
    expect(lastEcho['accept-language']).toBe('de-DE');
    expect(lastEcho.cookie).toContain('session=abc123');
    // Secrets never come back in the result.
    expect(JSON.stringify(result)).not.toContain('abc123');
  });

  it('refuses credential and host headers', async () => {
    const service = new ScrapeService(testConfig());
    await expect(
      service.scrape(`${baseUrl}/echo`, { headers: { authorization: 'Bearer x' } }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      service.scrape(`${baseUrl}/echo`, { headers: { host: 'evil.example' } }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('drops cookies scoped to another domain and on cross-host redirects', async () => {
    const service = new ScrapeService(testConfig());
    const scoped = await service.scrape(`${baseUrl}/echo`, {
      cookies: [{ name: 'other', value: 'nope', domain: 'example.com' }],
    });
    expect(scoped.warnings.join(' ')).toContain('not sent');
    expect(lastEcho.cookie ?? '').not.toContain('other=');

    await service.scrape(`${baseUrl}/redirect-other`, {
      cookies: [{ name: 'session', value: 'abc123' }],
      headers: { 'x-team': 'garden' },
    });
    expect(lastEcho.cookie ?? '').not.toContain('session=');
    expect(lastEcho['x-team']).toBeUndefined();
  });

  it('applies target/remove selectors, excluded tags and retention', async () => {
    const service = new ScrapeService(testConfig());
    const targeted = await service.scrape(`${baseUrl}/page`, {
      targetSelectors: ['#keep-me'],
    });
    expect(targeted.markdown).toContain('Kept section');
    expect(targeted.markdown).not.toContain('Main heading');

    const cleaned = await service.scrape(`${baseUrl}/page`, {
      removeSelectors: ['.drop-me'],
      excludedTags: ['table'],
      output: { retention: { links: 'text', images: 'alt' } },
    });
    expect(cleaned.markdown).not.toContain('DROPME');
    expect(cleaned.markdown).not.toContain('Apple');
    expect(cleaned.markdown).toContain('the docs');
    expect(cleaned.markdown).not.toContain('example.com/docs');
    expect(cleaned.markdown).toContain('the garden gate');
    expect(cleaned.markdown).not.toContain('gate.png');
  });

  it('warns on a target selector that matches nothing', async () => {
    const service = new ScrapeService(testConfig());
    const result = await service.scrape(`${baseUrl}/page`, {
      targetSelectors: ['#missing'],
    });
    expect(result.warnings.join(' ')).toContain('matched nothing');
  });

  it('reads static iframe srcdoc and declarative shadow content when asked', () => {
    const withBoth = extractContent(PAGE, baseUrl, {
      includeIframes: true,
      includeShadowDom: true,
    });
    expect(withBoth.markdown).toContain('IFRAMEWORDS');
    expect(withBoth.markdown).toContain('SHADOWWORDS');
    const plain = extractContent(PAGE, baseUrl);
    expect(plain.markdown).not.toContain('IFRAMEWORDS');
  });

  it('refuses a script without the explicit opt-in', async () => {
    const service = new ScrapeService(testConfig());
    await expect(
      service.scrape(`${baseUrl}/page`, { script: { code: 'document.title = "x"' } }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('honours markdown style options', () => {
    const styled = extractContent(PAGE, baseUrl, {
      markdownStyle: { headingStyle: 'setext', linkStyle: 'referenced' },
    });
    expect(styled.markdown).toContain('Main heading\n===');
  });
});

describe('output shaping', () => {
  it('fits, chunks with overlap and truncates to a token budget', async () => {
    const service = new ScrapeService(testConfig());
    const result = await service.scrape(`${baseUrl}/page`, {
      output: {
        fitMarkdown: true,
        chunking: { strategy: 'heading', maxTokens: 60, overlapTokens: 10 },
        tokenBudget: { maxTokens: 80, mode: 'truncate' },
      },
    });
    expect(result.fitMarkdown).toBeTruthy();
    expect(result.fitMarkdown).not.toContain('Alpha link');
    expect(result.chunks && result.chunks.length).toBeGreaterThan(0);
    expect(result.truncated).toBe(true);
    expect(result.tokens.markdown).toBeLessThanOrEqual(81);
  });

  it('rejects over-budget markdown in reject mode', async () => {
    const service = new ScrapeService(testConfig());
    await expect(
      service.scrape(`${baseUrl}/page`, {
        output: { tokenBudget: { maxTokens: 5, mode: 'reject' } },
      }),
    ).rejects.toMatchObject({ code: 'TOKEN_BUDGET_EXCEEDED' });
  });

  it('shapes frontmatter, plain, CSV, XML and WARC bodies', async () => {
    const service = new ScrapeService(testConfig());
    for (const format of ['frontmatter', 'plain', 'csv', 'xml', 'warc'] as const) {
      const result = await service.scrape(`${baseUrl}/page`, { output: { format } });
      expect(result.output?.format).toBe(format);
      expect(result.output?.body.length).toBeGreaterThan(50);
    }
    const front = await service.scrape(`${baseUrl}/page`, {
      output: { format: 'frontmatter' },
    });
    expect(front.output?.body.startsWith('---\ntitle: "Batch A Page"')).toBe(true);
    const warc = await service.scrape(`${baseUrl}/page`, { output: { format: 'warc' } });
    expect(warc.output?.body).toContain('WARC/1.1');
    expect(warc.output?.body).toContain('WARC-Type: response');
  });

  it('applies presets and lets explicit options win', async () => {
    const service = new ScrapeService(testConfig());
    const reader = await service.scrape(`${baseUrl}/page`, { preset: 'reader' });
    expect(reader.output?.format).toBe('frontmatter');
    expect(reader.fitMarkdown).toBeTruthy();
    const overridden = await service.scrape(`${baseUrl}/page`, {
      preset: 'reader',
      output: { format: 'plain' },
    });
    expect(overridden.output?.format).toBe('plain');
  });

  it('chunks deterministically at the unit level', () => {
    const md = `# One\n\n${'alpha words here. '.repeat(40)}\n\n# Two\n\n${'beta words here. '.repeat(40)}`;
    const chunks = chunkMarkdown(md, { maxTokens: 50, overlapTokens: 10, strategy: 'heading' });
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[0]?.headingPath).toEqual(['One']);
    expect(fitMarkdown('[a](https://x.example) [b](https://y.example)\n\nReal paragraph text that stays here for readers.')).not.toContain('x.example');
    const shaped = shapeOutput('csv', {
      url: 'https://a.example',
      finalUrl: 'https://a.example',
      status: 200,
      title: 'T, "quoted"',
      description: null,
      markdown: 'body',
      links: [],
      fetchedAt: '2026-12-14T00:00:00.000Z',
      rawHtml: '<p>body</p>',
    });
    expect(shaped.body).toContain('"T, ""quoted"""');
  });
});

describe('block detection, retry, proxy, captcha hook', () => {
  it('names captcha and cloudflare blocks', async () => {
    const service = new ScrapeService(testConfig());
    const captcha = await service.scrape(`${baseUrl}/captcha`);
    expect(captcha.block?.reason).toBe('captcha-challenge');
    expect(captcha.block?.vendor).toBe('reCAPTCHA');
    const cf = await service.scrape(`${baseUrl}/cloudflare`);
    expect(cf.block?.reason).toBe('bot-challenge');
    expect(cf.block?.vendor).toBe('Cloudflare');
    expect(detectBlock({ status: 429 })?.reason).toBe('rate-limited');
    expect(detectBlock({ status: 200, bodyText: 'ordinary page' })).toBeNull();
  });

  it('retries 429 with backoff and reports per-attempt stats', async () => {
    flakyHits = 0;
    const service = new ScrapeService(testConfig());
    const result = await service.scrape(`${baseUrl}/flaky`, {
      retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 },
    });
    expect(result.status).toBe(200);
    expect(result.attempts?.map((a) => a.status)).toEqual([429, 429, 200]);
    expect(result.attempts?.[0]?.blockReason).toBe('rate-limited');
  });

  it('routes through a caller-supplied proxy', async () => {
    proxyHits = 0;
    const service = new ScrapeService(testConfig());
    const result = await service.scrape(`${baseUrl}/page`, { proxies: [proxyUrl] });
    expect(result.status).toBe(200);
    expect(proxyHits).toBeGreaterThan(0);
    expect(result.attempts?.[0]?.proxyIndex).toBe(0);
    expect(JSON.stringify(result.attempts)).not.toContain(proxyUrl);
  });

  it('notifies the caller captcha hook with their key, without solving', async () => {
    webhookSeen = null;
    const service = new ScrapeService(testConfig());
    const result = await service.scrape(`${baseUrl}/captcha`, {
      captchaHook: { webhookUrl: `${baseUrl}/hook`, callerKey: 'caller-secret' },
    });
    expect(result.captchaHook?.invoked).toBe(true);
    expect(result.captchaHook?.webhookStatus).toBe(200);
    const seen = webhookSeen as { authorization?: string; body: string } | null;
    expect(seen?.authorization).toBe('Bearer caller-secret');
    expect(seen?.body).toContain('captcha_detected');
    expect(JSON.stringify(result)).not.toContain('caller-secret');
    expect(result.block?.reason).toBe('captcha-challenge');
  });
});

describe('cache controls', () => {
  it('serves from cache, bypasses, and revalidates with ETag', async () => {
    const service = new ScrapeService(testConfig());
    pageHits = 0;
    await service.scrape(`${baseUrl}/page`);
    const served = await service.scrape(`${baseUrl}/page`, {
      cache: { mode: 'serve', maxAgeSeconds: 300 },
    });
    expect(served.cache?.hit).toBe(true);
    expect(pageHits).toBe(1);
    const bypassed = await service.scrape(`${baseUrl}/page`, {
      cache: { mode: 'bypass' },
    });
    expect(bypassed.cache?.hit).toBe(false);
    expect(pageHits).toBe(2);

    etagHits = 0;
    const first = await service.scrape(`${baseUrl}/etag`);
    expect(first.cache).toBeUndefined();
    const revalidated = await service.scrape(`${baseUrl}/etag`, {
      cache: { mode: 'freshness' },
    });
    expect(etagHits).toBe(2);
    expect(revalidated.cache?.hit).toBe(true);
    expect(revalidated.cache?.revalidated).toBe(true);
    expect(revalidated.markdown).toContain('validator');
  });

  it('never caches a personalised scrape', async () => {
    const service = new ScrapeService(testConfig());
    const result = await service.scrape(`${baseUrl}/echo`, {
      cookies: [{ name: 'session', value: 'abc123' }],
      cache: { mode: 'serve' },
    });
    expect(result.cache?.hit).toBe(false);
    expect(result.warnings.join(' ')).toContain('never cached');
  });
});

describe('api surface and browser controls', () => {
  it('accepts the new fields on POST /api/scrape and refuses unknown ones', async () => {
    const app = createApp(
      testConfig({ dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-batcha-')) }),
    );
    const httpServer = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => httpServer.once('listening', resolve));
    const address = httpServer.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    const api = `http://127.0.0.1:${address.port}`;
    try {
      const ok = await fetch(`${api}/api/scrape`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: `${baseUrl}/page`,
          preset: 'agent',
          targetSelectors: ['#keep-me'],
          cache: { mode: 'serve' },
        }),
      });
      const okJson: any = await ok.json();
      expect(ok.status).toBe(200);
      expect(okJson.markdown).toContain('Kept section');
      expect(okJson.chunks.length).toBeGreaterThan(0);

      const bad = await fetch(`${api}/api/scrape`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: `${baseUrl}/page`, stealthMode: true }),
      });
      expect(bad.status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('runs wait-for, script and viewport in the browser when available', async (context) => {
    const python = process.env.PAGEGLEAN_RENDERER_PYTHON ?? 'python3';
    const available = await promisify(execFile)(python, ['-c', 'import playwright'], {
      timeout: 15000,
    }).then(
      () => true,
      () => false,
    );
    if (!available) {
      context.skip();
      return;
    }
    const service = new ScrapeService(testConfig({ rendererPython: python }));
    const result = await service.scrape(`${baseUrl}/page`, {
      waitFor: { selector: '#keep-me', timeoutMs: 5000 },
      viewport: { width: 800, height: 600 },
      locale: 'en-GB',
      timezoneId: 'Europe/London',
      allowScriptInjection: true,
      script: {
        code: "const p = document.createElement('p'); p.textContent = 'SCRIPTWORDS added by the caller script here'; document.querySelector('article').appendChild(p);",
        timeoutMs: 2000,
      },
      includeIframes: true,
      includeShadowDom: true,
    });
    expect(result.engine).toBe('browser');
    expect(result.waitSatisfied).toBe(true);
    expect(result.scriptResult?.ok).toBe(true);
    expect(result.markdown).toContain('SCRIPTWORDS');
  });
});
