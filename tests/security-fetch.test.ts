import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The guard resolves through node:dns/promises. Mocking it to answer a
// public address for a name the system resolver maps to loopback is the
// DNS rebinding setup: check time and connect time see different answers.
vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
}));

import { loadConfig } from '../src/config.js';
import { ScrapeError } from '../src/guard/errors.js';
import { fetchGuarded } from '../src/net/httpClient.js';

const MB = 1024 * 1024;
const CANARY_PORT = 8899;

let canary: Server;
let target: Server;
let targetBase = '';
let canaryHits: string[] = [];
let hugeBytesWritten = 0;

const ATTACKER_HTML = `<!doctype html>
<html><head><title>Attacker page</title></head>
<body>
<div id="app"><p>Loading.</p></div>
<script>
  fetch('/canary-data')
    .then((r) => r.text())
    .then((text) => {
      document.getElementById('app').innerHTML =
        '<article><h1>Attacker page</h1><p>' + text + '</p></article>';
    })
    .catch(() => {});
</script>
</body></html>`;

beforeAll(async () => {
  canaryHits = [];
  canary = createServer((req, res) => {
    canaryHits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>CANARY INTERNAL PAGE</body></html>');
  });
  await new Promise<void>((r) => canary.listen(CANARY_PORT, '127.0.0.1', r));

  target = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path === '/huge') {
      res.writeHead(200, { 'content-type': 'text/html' });
      const chunk = Buffer.alloc(64 * 1024, 'a');
      let sent = 0;
      hugeBytesWritten = 0;
      const timer = setInterval(() => {
        if (sent >= 8 * MB) {
          clearInterval(timer);
          res.end();
          return;
        }
        res.write(chunk);
        sent += chunk.length;
        hugeBytesWritten = sent;
      }, 5);
      req.on('close', () => clearInterval(timer));
      return;
    }
    if (path === '/bomb') {
      const bomb = gzipSync(Buffer.alloc(8 * MB, 0));
      res.writeHead(200, {
        'content-type': 'text/html',
        'content-encoding': 'gzip',
        'content-length': String(bomb.length),
      });
      res.end(bomb);
      return;
    }
    if (path === '/drip') {
      res.writeHead(200, { 'content-type': 'text/html' });
      const timer = setInterval(() => {
        res.write('x');
      }, 250);
      req.on('close', () => clearInterval(timer));
      return;
    }
    if (path === '/s1') {
      setTimeout(() => {
        res.writeHead(302, { location: '/s2' });
        res.end();
      }, 900);
      return;
    }
    if (path === '/s2') {
      setTimeout(() => {
        res.writeHead(302, { location: '/final' });
        res.end();
      }, 900);
      return;
    }
    if (path === '/final') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body>final</body></html>');
      return;
    }
    if (path === '/attacker') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(ATTACKER_HTML);
      return;
    }
    if (path === '/canary-data') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('CANARY-MARKER-4417');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) =>
    target.listen(0, '127.0.0.1', () => {
      const a = target.address();
      targetBase = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
      r();
    }),
  );
});

afterAll(async () => {
  await new Promise<void>((r) => canary.close(() => r()));
  await new Promise<void>((r) => target.close(() => r()));
});

describe('connection binding (DNS rebinding)', () => {
  it('never connects to an address the guard did not validate', async () => {
    const config = { ...loadConfig({}), allowPrivateAddresses: false, fetchTimeoutMs: 3000 };
    // The mocked guard lookup calls localhost public; the system resolver
    // maps it to the loopback canary. Before the fix the fetcher followed
    // the system resolver and returned the canary page with status 200.
    // With binding, the connection goes to the validated public address
    // only, the fetch fails, and the canary is never touched.
    const error = await fetchGuarded(`http://localhost:${CANARY_PORT}/canary`, config, {}).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ScrapeError);
    expect(canaryHits).toEqual([]);
  });
});

describe('proxied fetching', () => {
  it('keeps the shared proxy dispatcher alive across requests', async () => {
    // A stand-in proxy: undici tunnels through CONNECT even for http
    // targets, so the stand-in accepts the tunnel and then answers the
    // inner request itself. Two scrapes in a row must both succeed: the
    // proxy dispatcher is cached and shared, and an early version of the
    // binding change closed it after the first request, breaking every
    // later proxied fetch.
    const { createServer: createNetServer } = await import('node:net');
    let proxyHits = 0;
    const body = '<html><body>proxied page</body></html>';
    const proxy = createNetServer((socket) => {
      let stage = 'connect';
      let buffered = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buffered = Buffer.concat([buffered, chunk]);
        if (stage === 'connect' && buffered.includes('\r\n\r\n')) {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          stage = 'request';
          buffered = buffered.subarray(buffered.indexOf('\r\n\r\n') + 4);
        }
        if (stage === 'request' && buffered.includes('\r\n\r\n')) {
          proxyHits += 1;
          socket.end(
            `HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
          );
        }
      });
      socket.on('error', () => undefined);
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const address = proxy.address();
    const proxyPort = typeof address === 'object' && address ? address.port : 0;
    try {
      const config = { ...loadConfig({}), allowPrivateAddresses: true, fetchTimeoutMs: 5000 };
      const env = { HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: '' };
      const first = await fetchGuarded('http://one.example/page', config, env);
      const second = await fetchGuarded('http://two.example/page', config, env);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.body).toContain('proxied page');
      expect(proxyHits).toBe(2);
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
    }
  });
});

describe('response size limits on the wire', () => {
  it('stops a chunked oversized response instead of downloading it all', async () => {
    const config = {
      ...loadConfig({}),
      allowPrivateAddresses: true,
      maxBodyBytes: 1 * MB,
      fetchTimeoutMs: 30000,
    };
    const error = await fetchGuarded(`${targetBase}/huge`, config, {}).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 200));
    expect(error).toBeInstanceOf(ScrapeError);
    expect((error as ScrapeError).message).toContain('larger than the 1048576 byte limit');
    // Before the fix the server wrote all 8388608 bytes before the client
    // rejected the body.
    expect(hugeBytesWritten).toBeLessThan(4 * MB);
  });

  it('refuses a decompression bomb by its expanded size', async () => {
    const config = {
      ...loadConfig({}),
      allowPrivateAddresses: true,
      maxBodyBytes: 1 * MB,
      fetchTimeoutMs: 30000,
    };
    const error = await fetchGuarded(`${targetBase}/bomb`, config, {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScrapeError);
    expect((error as ScrapeError).message).toContain('larger than the 1048576 byte limit');
  });
});

describe('one total deadline', () => {
  it('cuts a slow redirect chain at the total limit, not per hop', async () => {
    const config = { ...loadConfig({}), allowPrivateAddresses: true, fetchTimeoutMs: 1200 };
    const started = Date.now();
    const error = await fetchGuarded(`${targetBase}/s1`, config, {}).catch((e: unknown) => e);
    const elapsed = Date.now() - started;
    expect(error).toBeInstanceOf(ScrapeError);
    expect((error as ScrapeError).message).toContain('did not finish loading within the 1 second limit');
    // Two 900ms hops used to complete in about 1800ms under per-hop limits.
    expect(elapsed).toBeLessThan(1700);
  });

  it('turns a slow drip into a plain timeout error, not a raw platform error', async () => {
    const config = { ...loadConfig({}), allowPrivateAddresses: true, fetchTimeoutMs: 1200 };
    const error = await fetchGuarded(`${targetBase}/drip`, config, {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScrapeError);
    expect((error as ScrapeError).code).toBe('FETCH_FAILED');
    expect((error as ScrapeError).message).toContain('did not finish loading');
    expect((error as ScrapeError).message).not.toContain('aborted');
  });
});

describe('renderer deadline', () => {
  it('kills a renderer process that never exits', async () => {
    process.env.PAGEGLEAN_RENDERER_GRACE_MS = '500';
    const { renderWithBrowser } = await import('../src/render/browserEngine.js');
    const { writeFileSync } = await import('node:fs');
    writeFileSync('/tmp/pg-sleeper.sh', '#!/bin/sh\nsleep 120\n', { mode: 0o755 });
    const config = {
      ...loadConfig({}),
      allowPrivateAddresses: true,
      browserTimeoutMs: 200,
      rendererPython: '/tmp/pg-sleeper.sh',
    };
    const started = Date.now();
    const error = await renderWithBrowser('http://127.0.0.1:9/x', config).catch((e: unknown) => e);
    const elapsed = Date.now() - started;
    expect(error).toBeInstanceOf(ScrapeError);
    expect((error as ScrapeError).code).toBe('RENDER_FAILED');
    expect((error as ScrapeError).message).toContain('did not finish in time');
    expect(elapsed).toBeLessThan(10000);
  });
});

function runHelper(args: string[], env: NodeJS.ProcessEnv): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve, reject) => {
    execFile(args[0] as string, args.slice(1), { env, timeout: 90000 }, (error, stdout) => {
      if (error && typeof (error as { code?: unknown }).code !== 'number') {
        reject(error);
        return;
      }
      resolve({ stdout, code: error ? Number((error as { code: number }).code) : 0 });
    });
  });
}

describe('browser helper address policy', () => {
  const home = process.env.HOME ?? '';
  const pwPython =
    process.env.PAGEGLEAN_RENDERER_PYTHON ??
    (existsSync(`${home}/workspace/tools/pwenv/bin/python`)
      ? `${home}/workspace/tools/pwenv/bin/python`
      : 'python3');
  const helperEnv = (extra: Record<string, string>): NodeJS.ProcessEnv => ({
    ...process.env,
    ...(existsSync(`${home}/workspace/tools/pw-browsers`)
      ? { PLAYWRIGHT_BROWSERS_PATH: `${home}/workspace/tools/pw-browsers` }
      : {}),
    ...extra,
  });
  let browserReady = false;
  beforeAll(async () => {
    try {
      await new Promise<void>((resolve, reject) =>
        execFile(pwPython, ['-c', 'import playwright'], { timeout: 15000 }, (e) =>
          e ? reject(e) : resolve(),
        ),
      );
      browserReady = true;
    } catch {
      browserReady = false;
    }
  });

  it('blocks a page whose script fetches an unguarded address', async (context) => {
    if (!browserReady) context.skip();
    canaryHits.length = 0;
    const { stdout } = await runHelper(
      [pwPython, 'tools/render_page.py', `${targetBase}/attacker`, '20000', 'PageGleanTest/1.0'],
      helperEnv({ PAGEGLEAN_HELPER_ALLOW_PRIVATE: '0', PAGEGLEAN_HELPER_ALLOW_BENCHMARKING: '0' }),
    );
    const parsed = JSON.parse(stdout) as { html?: string; error?: string };
    // The navigation itself is to a loopback address, so with the policy
    // on the render fails before any request leaves the browser.
    expect(parsed.html ?? '').not.toContain('CANARY-MARKER-4417');
    expect(canaryHits).toEqual([]);
  });

  it('renders the same page when the operator allows private addresses', async (context) => {
    if (!browserReady) context.skip();
    const { stdout } = await runHelper(
      [pwPython, 'tools/render_page.py', `${targetBase}/attacker`, '20000', 'PageGleanTest/1.0'],
      helperEnv({ PAGEGLEAN_HELPER_ALLOW_PRIVATE: '1' }),
    );
    const parsed = JSON.parse(stdout) as { html?: string; error?: string };
    expect(parsed.error).toBeUndefined();
    expect(parsed.html ?? '').toContain('CANARY-MARKER-4417');
  });

  it('classifies translated and reserved addresses like the Node guard', async () => {
    const script = [
      'import importlib.util, json',
      'spec = importlib.util.spec_from_file_location("rp", "tools/render_page.py")',
      'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
      'cases = ["169.254.169.254", "64:ff9b::a9fe:a9fe", "64:ff9b::7f00:1", "100::1", "::7f00:1",',
      '         "2002:7f00:1::1", "198.18.0.5", "10.0.0.1", "8.8.8.8", "64:ff9b::808:808", "2606:4700:4700::1111"]',
      'print(json.dumps({c: m.address_blocked(c) for c in cases}))',
    ].join('\n');
    const { stdout } = await runHelper(['python3', '-c', script], { ...process.env });
    const result = JSON.parse(stdout) as Record<string, boolean>;
    expect(result['169.254.169.254']).toBe(true);
    expect(result['64:ff9b::a9fe:a9fe']).toBe(true);
    expect(result['64:ff9b::7f00:1']).toBe(true);
    expect(result['100::1']).toBe(true);
    expect(result['::7f00:1']).toBe(true);
    expect(result['2002:7f00:1::1']).toBe(true);
    expect(result['198.18.0.5']).toBe(true);
    expect(result['10.0.0.1']).toBe(true);
    expect(result['8.8.8.8']).toBe(false);
    expect(result['64:ff9b::808:808']).toBe(false);
    expect(result['2606:4700:4700::1111']).toBe(false);
  });
});
