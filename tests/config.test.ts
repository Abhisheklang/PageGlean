import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

// Startup configuration validation: a value the operator typed wrong
// stops the process with a plain message naming the variable and the
// values it accepts, instead of silently becoming a default.

describe('loadConfig validation', () => {
  it('returns the documented defaults for an empty environment', () => {
    const config = loadConfig({});
    expect(config.port).toBe(3000);
    expect(config.requireKeys).toBe(false);
    expect(config.adminToken).toBeNull();
    expect(config.embeddings).toBeNull();
    expect(config.keyRateLimitPerMinute).toBe(60);
    expect(config.keyMonthlyQuota).toBe(10_000);
  });

  it.each([
    ['PORT', 'abc'],
    ['PORT', '70000'],
    ['PORT', '0'],
    ['PAGEGLEAN_RATE_LIMIT_MAX', '-1'],
    ['PAGEGLEAN_RATE_LIMIT_MAX', '1.5'],
    ['PAGEGLEAN_FETCH_TIMEOUT_MS', 'soon'],
    ['PAGEGLEAN_MAX_CONCURRENT_JOBS', '0'],
    ['PAGEGLEAN_KEY_MONTHLY_QUOTA', '-5'],
  ])('rejects %s=%s naming the variable', (name, value) => {
    expect(() => loadConfig({ [name]: value })).toThrowError(ConfigError);
    expect(() => loadConfig({ [name]: value })).toThrowError(new RegExp(name));
  });

  it.each([
    ['PAGEGLEAN_ALLOW_PRIVATE', 'yes'],
    ['PAGEGLEAN_REQUIRE_KEYS', 'true'],
    ['PAGEGLEAN_SNAPSHOTS', 'on'],
  ])('rejects a switch value other than 1 or 0: %s=%s', (name, value) => {
    expect(() => loadConfig({ [name]: value })).toThrowError(/must be 1 or 0/);
  });

  it('refuses to require keys without an admin token', () => {
    expect(() => loadConfig({ PAGEGLEAN_REQUIRE_KEYS: '1' })).toThrowError(
      /PAGEGLEAN_ADMIN_TOKEN/,
    );
    const config = loadConfig({ PAGEGLEAN_REQUIRE_KEYS: '1', PAGEGLEAN_ADMIN_TOKEN: 'tok' });
    expect(config.requireKeys).toBe(true);
    expect(config.adminToken).toBe('tok');
  });

  it('refuses a half configured embeddings endpoint, naming the missing part', () => {
    expect(() =>
      loadConfig({ PAGEGLEAN_EMBEDDINGS_BASE_URL: 'http://127.0.0.1:9/v1' }),
    ).toThrowError(/PAGEGLEAN_EMBEDDINGS_API_KEY/);
    const config = loadConfig({
      PAGEGLEAN_EMBEDDINGS_BASE_URL: 'http://127.0.0.1:9/v1',
      PAGEGLEAN_EMBEDDINGS_API_KEY: 'key',
      PAGEGLEAN_EMBEDDINGS_MODEL: 'stub-embed',
    });
    expect(config.embeddings).toEqual({
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'key',
      model: 'stub-embed',
    });
  });

  it('refuses a search base URL that is not a web address', () => {
    expect(() => loadConfig({ PAGEGLEAN_SEARCH_BASE_URL: 'not a url' })).toThrowError(
      /PAGEGLEAN_SEARCH_BASE_URL/,
    );
  });
});

describe('the server process', () => {
  let dataDir = '';

  afterAll(async () => {
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  function runServer(env: NodeJS.ProcessEnv): Promise<{
    exited: Promise<number | null>;
    output: () => string;
    kill: () => void;
  }> {
    const child = spawn('npx', ['tsx', 'src/index.ts'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let text = '';
    child.stdout.on('data', (chunk) => {
      text += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      text += String(chunk);
    });
    return Promise.resolve({
      exited: new Promise((resolve) => child.on('exit', (code) => resolve(code))),
      output: () => text,
      kill: () => child.kill('SIGKILL'),
    });
  }

  it('stops with a plain message and no stack trace on a bad value', async () => {
    const server = await runServer({ PAGEGLEAN_RATE_LIMIT_MAX: 'abc' });
    const code = await server.exited;
    expect(code).toBe(1);
    expect(server.output()).toContain('PAGEGLEAN_RATE_LIMIT_MAX');
    expect(server.output()).toContain('did not start');
    expect(server.output()).not.toMatch(/\n\s+at\s/);
  }, 30_000);

  it('starts on a good configuration and answers health', async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'pageglean-config-'));
    const port = 20000 + Math.floor(Math.random() * 20000);
    const server = await runServer({
      PORT: String(port),
      PAGEGLEAN_DATA_DIR: dataDir,
      PAGEGLEAN_SNAPSHOTS: '0',
    });
    try {
      const deadline = Date.now() + 20_000;
      let healthy = false;
      while (Date.now() < deadline) {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/health`);
          if (response.ok) {
            healthy = true;
            break;
          }
        } catch {
          // Not up yet.
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      expect(healthy).toBe(true);
      expect(server.output()).toContain('listening');
    } finally {
      server.kill();
    }
  }, 30_000);
});
