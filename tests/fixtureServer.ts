import { createServer, type Server } from 'node:http';
import { ARTICLE_HTML, JS_HTML, ROBOTS_TXT, TABLE_HTML } from './pages.js';

export interface FixtureServer {
  baseUrl: string;
  close: () => Promise<void>;
  stats: { slowHits: number; slowMaxConcurrent: number };
}

// A small HTTP server on a loopback address serving the fixture pages.
// Because it listens on 127.0.0.1, it doubles as the private-address
// target for the SSRF block test.
const SLOW_HTML = `<!doctype html>
<html><head><title>Slow fixture</title></head>
<body><main><article><h1>Slow fixture</h1>
<p>${'A deliberately slow page for the concurrency tests. '.repeat(12)}</p>
</article></main></body></html>`;

export function startFixtureServer(): Promise<FixtureServer> {
  const stats = { slowHits: 0, slowMaxConcurrent: 0 };
  let slowCurrent = 0;
  const server: Server = createServer((request, response) => {
    const parsed = new URL(request.url ?? '/', 'http://fixture.local');
    const path = parsed.pathname;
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
    if (path === '/redirect') {
      response.writeHead(302, { location: '/article' });
      response.end();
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
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}
