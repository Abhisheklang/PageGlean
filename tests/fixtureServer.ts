import { createServer, type Server } from 'node:http';
import { ARTICLE_HTML, JS_HTML, ROBOTS_TXT, TABLE_HTML } from './pages.js';

export interface FixtureServer {
  baseUrl: string;
  close: () => Promise<void>;
}

// A small HTTP server on a loopback address serving the fixture pages.
// Because it listens on 127.0.0.1, it doubles as the private-address
// target for the SSRF block test.
export function startFixtureServer(): Promise<FixtureServer> {
  const server: Server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://fixture.local').pathname;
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
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}
