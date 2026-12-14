import { createServer, type Server } from 'node:http';
import {
  ACTIONS_HTML,
  ARTICLE_HTML,
  EMBED_HTML,
  EMBED_MANY_HTML,
  GOAL_GARDENS_HTML,
  GOAL_HOME_HTML,
  GOAL_OFFICE_HTML,
  JS_HTML,
  PICK_PRODUCT_HTML,
  PRODUCT_HTML,
  PRODUCT_HTML_V2,
  ROBOTS_TXT,
  embedGuardHtml,
  SITE_A_HTML,
  SITE_B_HTML,
  SITE_BLOCKED_HTML,
  SITE_DEEP_HTML,
  SITE_DEEPER_HTML,
  TABLE_HTML,
  WATCHED_HTML,
  WATCHED_HTML_V2,
  bingResultsHtml,
  siteHomeHtml,
  sitemapXml,
} from './pages.js';

export interface FixtureServer {
  baseUrl: string;
  close: () => Promise<void>;
  stats: { slowHits: number; slowMaxConcurrent: number };
  // The product and watched pages each exist in two versions. Tests
  // flip the version mid-run to simulate a site changing under a saved
  // recipe or a running monitor.
  setProductVersion: (version: 1 | 2) => void;
  setWatchedVersion: (version: 1 | 2) => void;
}

export interface FixtureOptions {
  // Where the fixture site's one external link points. Tests that crawl
  // with external links allowed pass a second fixture server's address;
  // everyone else gets a placeholder that is never fetched, because a
  // crawl without the external option never follows the link.
  externalBaseUrl?: string;
}

// A small HTTP server on a loopback address serving the fixture pages.
// Because it listens on 127.0.0.1, it doubles as the private-address
// target for the SSRF block test.
const SLOW_HTML = `<!doctype html>
<html><head><title>Slow fixture</title></head>
<body><main><article><h1>Slow fixture</h1>
<p>${'A deliberately slow page for the concurrency tests. '.repeat(12)}</p>
</article></main></body></html>`;

// A tiny valid WAV file, generated in code: a tenth of a second of a
// 440 Hz tone, mono, 16-bit samples at 8000 Hz. It exists so the
// media transcription tests can serve a real audio file without
// checking a binary into the repository.
export function tinyWavBytes(): Buffer {
  const sampleRate = 8000;
  const samples = 800;
  const dataBytes = samples * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < samples; index += 1) {
    const value = Math.round(Math.sin((2 * Math.PI * 440 * index) / sampleRate) * 8000);
    buffer.writeInt16LE(value, 44 + index * 2);
  }
  return buffer;
}

export function startFixtureServer(options: FixtureOptions = {}): Promise<FixtureServer> {
  const stats = { slowHits: 0, slowMaxConcurrent: 0 };
  const externalBaseUrl = options.externalBaseUrl ?? 'https://example.com';
  let slowCurrent = 0;
  let productVersion: 1 | 2 = 1;
  let watchedVersion: 1 | 2 = 1;
  const server: Server = createServer((request, response) => {
    const parsed = new URL(request.url ?? '/', 'http://fixture.local');
    const path = parsed.pathname;
    const selfBase = `http://${request.headers.host ?? 'fixture.local'}`;
    if (path === '/sitemap.xml') {
      response.writeHead(200, { 'content-type': 'application/xml' });
      response.end(sitemapXml(selfBase));
      return;
    }
    if (path === '/bing-search') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(bingResultsHtml(selfBase));
      return;
    }
    if (path === '/site/' || path === '/site') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(siteHomeHtml(`${externalBaseUrl}/article`));
      return;
    }
    if (path === '/site/a') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(SITE_A_HTML);
      return;
    }
    if (path === '/site/b') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(SITE_B_HTML);
      return;
    }
    if (path === '/site/deep') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(SITE_DEEP_HTML);
      return;
    }
    if (path === '/site/deep/deeper') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(SITE_DEEPER_HTML);
      return;
    }
    if (path === '/site/blocked') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(SITE_BLOCKED_HTML);
      return;
    }
    if (path === '/slow') {
      // Answers after a delay and records how many slow requests were in
      // flight at once, so tests can prove the caller's concurrency cap.
      stats.slowHits += 1;
      slowCurrent += 1;
      stats.slowMaxConcurrent = Math.max(stats.slowMaxConcurrent, slowCurrent);
      const msParam = Number(parsed.searchParams.get('ms') ?? '1000');
      const ms = Number.isFinite(msParam) ? Math.min(5000, Math.max(0, msParam)) : 1000;
      setTimeout(() => {
        slowCurrent -= 1;
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(SLOW_HTML);
      }, ms);
      return;
    }
    if (path === '/robots.txt') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(ROBOTS_TXT);
      return;
    }
    if (path === '/article') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(ARTICLE_HTML);
      return;
    }
    if (path === '/table') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(TABLE_HTML);
      return;
    }
    if (path === '/js') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(JS_HTML);
      return;
    }
    if (path === '/product') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(productVersion === 1 ? PRODUCT_HTML : PRODUCT_HTML_V2);
      return;
    }
    if (path === '/watched') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(watchedVersion === 1 ? WATCHED_HTML : WATCHED_HTML_V2);
      return;
    }
    if (path === '/goal/' || path === '/goal') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(GOAL_HOME_HTML);
      return;
    }
    if (path === '/goal/gardens') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(GOAL_GARDENS_HTML);
      return;
    }
    if (path === '/goal/office') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(GOAL_OFFICE_HTML);
      return;
    }
    if (path === '/actions') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(ACTIONS_HTML);
      return;
    }
    if (path === '/pixel') {
      // A one-pixel GIF, so the actions page has a subresource the
      // browser really loads.
      response.writeHead(200, { 'content-type': 'image/gif' });
      response.end(
        Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
      );
      return;
    }
    if (path === '/media.wav') {
      response.writeHead(200, { 'content-type': 'audio/wav' });
      response.end(tinyWavBytes());
      return;
    }
    if (path === '/embed') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(EMBED_HTML);
      return;
    }
    if (path === '/embed-many') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(EMBED_MANY_HTML);
      return;
    }
    if (path === '/embed-guarded') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(embedGuardHtml(selfBase));
      return;
    }
    if (path === '/pick-product') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(PICK_PRODUCT_HTML);
      return;
    }
    if (path === '/redirect') {
      response.writeHead(302, { location: '/article' });
      response.end();
      return;
    }
    if (path === '/about' || path === '/pricing') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(
        `<!doctype html><html><head><title>Fixture ${path.slice(1)}</title></head><body><main><h1>Fixture ${path.slice(1)} page</h1><p>${'A common path page for the mapping and seeding tests. '.repeat(8)}</p></main></body></html>`,
      );
      return;
    }
    if (path === '/feed.xml') {
      response.writeHead(200, { 'content-type': 'application/rss+xml' });
      response.end(
        `<?xml version="1.0"?><rss version="2.0"><channel><title>Fixture feed</title>` +
          `<item><title>Article</title><link>${selfBase}/article</link></item>` +
          `<item><title>Table</title><link>${selfBase}/table</link></item>` +
          `</channel></rss>`,
      );
      return;
    }
    if (path === '/capture') {
      // A tall page for full-page screenshots, with console output, a
      // download link, and a marker that reports whether local
      // storage already held a value when the page loaded, so profile
      // persistence can be checked from the rendered HTML.
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(
        `<!doctype html><html><head><title>Capture fixture</title>` +
          `<link rel="alternate" type="application/rss+xml" href="/feed.xml"></head><body>` +
          `<main><h1>Capture fixture</h1><p id="profile-marker">profile:unknown</p>` +
          `<a id="dl-report" href="/files/report.txt" download>Download the report</a>` +
          `<a id="dl-exe" href="/files/evil.exe" download>Download the program</a>` +
          `<a id="dl-big" href="/files/big.txt" download>Download the big file</a>` +
          `<div style="height:2400px;background:linear-gradient(#ffffff,#88aaff)"></div>` +
          `<p>Bottom of the capture fixture.</p></main>` +
          `<script>` +
          `console.log('capture fixture ready');` +
          `console.warn('capture fixture warning');` +
          `var seen = localStorage.getItem('pageglean-fixture');` +
          `document.getElementById('profile-marker').textContent = 'profile:' + (seen ? 'returning' : 'new');` +
          `localStorage.setItem('pageglean-fixture', '1');` +
          `document.cookie = 'fixture-session=abc; path=/';` +
          `</script></body></html>`,
      );
      return;
    }
    if (path === '/files/report.txt') {
      response.writeHead(200, {
        'content-type': 'text/plain',
        'content-disposition': 'attachment; filename="report.txt"',
      });
      response.end('Fixture report contents.\n');
      return;
    }
    if (path === '/files/evil.exe') {
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="evil.exe"',
      });
      response.end('not really a program');
      return;
    }
    if (path === '/files/big.txt') {
      response.writeHead(200, {
        'content-type': 'text/plain',
        'content-disposition': 'attachment; filename="big.txt"',
      });
      response.end('x'.repeat(200_000));
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('no such fixture page');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('fixture server did not get a port');
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        stats,
        setProductVersion: (version) => {
          productVersion = version;
        },
        setWatchedVersion: (version) => {
          watchedVersion = version;
        },
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}
