import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

// The pg- key platform: creation through the admin token, the secret
// shown once and never stored in plain text, scope enforcement,
// revocation, rotation, per-key limits and usage metering.

const ADMIN = 'test-admin-token';

let fixtures: FixtureServer;
let app: RunningApp;
let dataDir: string;

async function call(
  baseUrl: string,
  method: string,
  route: string,
  options: { body?: unknown; key?: string; token?: string; cookie?: string; adminHeader?: boolean } = {},
): Promise<{ status: number; json: any; headers: Headers }> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.key) headers['authorization'] = `Bearer ${options.key}`;
  if (options.token) headers['authorization'] = `Bearer ${options.token}`;
  if (options.cookie) headers['cookie'] = options.cookie;
  if (options.adminHeader) headers['x-pageglean-admin'] = '1';
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, headers: response.headers };
}

async function createKey(
  baseUrl: string,
  body: Record<string, unknown>,
): Promise<{ key: any; secret: string }> {
  const created = await call(baseUrl, 'POST', '/api/keys', { body, token: ADMIN });
  expect(created.status).toBe(201);
  return created.json;
}

beforeAll(async () => {
  fixtures = await startFixtureServer();
  dataDir = mkdtempSync(path.join(tmpdir(), 'pageglean-keys-'));
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      adminToken: ADMIN,
      requireKeys: true,
      dataDir,
      rateLimitMax: 100_000,
    }),
  );
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('key management', () => {
  it('refuses key creation without the admin credential', async () => {
    const refused = await call(app.baseUrl, 'POST', '/api/keys', {
      body: { name: 'Nope', scopes: ['scrape'] },
    });
    expect(refused.status).toBe(401);
    const listed = await call(app.baseUrl, 'GET', '/api/keys', {});
    expect(listed.status).toBe(401);
  });

  it('creates a key showing the secret once, and lists metadata without it', async () => {
    const { key, secret } = await createKey(app.baseUrl, {
      name: 'Main scraper',
      scopes: ['scrape'],
    });
    expect(secret).toMatch(/^pg-[0-9a-f]{12}-[0-9a-f]{64}$/);
    expect(secret.startsWith(`pg-${key.id}-`)).toBe(true);
    expect(key.suffix).toBe(secret.slice(-4));
    expect(key).not.toHaveProperty('hash');
    expect(key).not.toHaveProperty('salt');

    const listed = await call(app.baseUrl, 'GET', '/api/keys', { token: ADMIN });
    expect(listed.status).toBe(200);
    expect(listed.json.count).toBeGreaterThanOrEqual(1);
    const found = listed.json.keys.find((entry: any) => entry.id === key.id);
    expect(found).toBeDefined();
    expect(JSON.stringify(listed.json)).not.toContain(secret);

    // The stored file holds a hash, never the secret itself.
    const stored = readFileSync(path.join(dataDir, 'keys.json'), 'utf8');
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain(secret.split('-')[2] as string);
  });

  it('refuses a key presented in the query string', async () => {
    const { secret } = await createKey(app.baseUrl, { name: 'Query test', scopes: ['scrape'] });
    const response = await fetch(
      `${app.baseUrl}/api/snapshots?apiKey=${encodeURIComponent(secret)}`,
    );
    expect(response.status).toBe(401);
  });
});

describe('enforcement with keys required', () => {
  it('refuses a data request with no key and with a wrong key', async () => {
    const noKey = await postJson(app.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/article`,
    });
    expect(noKey.status).toBe(401);
    expect(noKey.json.error.code).toBe('UNAUTHORIZED');

    const wrong = await call(app.baseUrl, 'POST', '/api/scrape', {
      body: { url: `${fixtures.baseUrl}/article` },
      key: `pg-000000000000-${'0'.repeat(64)}`,
    });
    expect(wrong.status).toBe(401);
  });

  it('allows the matching scope and denies a missing one', async () => {
    const { secret } = await createKey(app.baseUrl, { name: 'Map only', scopes: ['map'] });
    const mapped = await call(app.baseUrl, 'POST', '/api/map', {
      body: { url: `${fixtures.baseUrl}/site/`, limit: 10 },
      key: secret,
    });
    expect(mapped.status).toBe(200);

    const denied = await call(app.baseUrl, 'POST', '/api/scrape', {
      body: { url: `${fixtures.baseUrl}/article` },
      key: secret,
    });
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe('FORBIDDEN');
    expect(denied.json.error.message).toContain('scrape');
  });

  it('denies the job list and the config summary to a key without the scrape scope', async () => {
    const { secret } = await createKey(app.baseUrl, { name: 'Parse only', scopes: ['parse'] });
    const jobs = await call(app.baseUrl, 'GET', '/api/jobs', { key: secret });
    expect(jobs.status).toBe(403);
    expect(jobs.json.error.code).toBe('FORBIDDEN');
    const summary = await call(app.baseUrl, 'GET', '/api/config/summary', { key: secret });
    expect(summary.status).toBe(403);
    expect(summary.json.error.code).toBe('FORBIDDEN');

    const { secret: scrapeSecret } = await createKey(app.baseUrl, {
      name: 'Scrape key',
      scopes: ['scrape'],
    });
    const jobsOk = await call(app.baseUrl, 'GET', '/api/jobs', { key: scrapeSecret });
    expect(jobsOk.status).toBe(200);
    const summaryOk = await call(app.baseUrl, 'GET', '/api/config/summary', { key: scrapeSecret });
    expect(summaryOk.status).toBe(200);
  });

  it('rejects a revoked key and accepts the rotated replacement', async () => {
    const { key, secret } = await createKey(app.baseUrl, {
      name: 'Rotate me',
      scopes: ['scrape'],
    });
    const works = await call(app.baseUrl, 'POST', '/api/scrape', {
      body: { url: `${fixtures.baseUrl}/article` },
      key: secret,
    });
    expect(works.status).toBe(200);

    const rotated = await call(app.baseUrl, 'POST', `/api/keys/${key.id}/rotate`, {
      token: ADMIN,
      body: undefined,
    });
    expect(rotated.status).toBe(200);
    const newSecret: string = rotated.json.secret;
    expect(newSecret).not.toBe(secret);
    expect(newSecret.startsWith(`pg-${key.id}-`)).toBe(true);

    const oldKey = await call(app.baseUrl, 'POST', '/api/scrape', {
      body: { url: `${fixtures.baseUrl}/article` },
      key: secret,
    });
    expect(oldKey.status).toBe(401);

    const newKey = await call(app.baseUrl, 'POST', '/api/scrape', {
      body: { url: `${fixtures.baseUrl}/article` },
      key: newSecret,
    });
    expect(newKey.status).toBe(200);

    const revoked = await call(app.baseUrl, 'POST', `/api/keys/${key.id}/revoke`, {
      token: ADMIN,
    });
    expect(revoked.status).toBe(200);
    expect(revoked.json.key.revoked).toBe(true);
    const afterRevoke = await call(app.baseUrl, 'POST', '/api/scrape', {
      body: { url: `${fixtures.baseUrl}/article` },
      key: newSecret,
    });
    expect(afterRevoke.status).toBe(401);
  });

  it('enforces the per-key per-minute limit and the monthly quota', async () => {
    const { key, secret } = await createKey(app.baseUrl, {
      name: 'Limited',
      scopes: ['scrape'],
      rateLimitPerMinute: 2,
      monthlyQuota: 3,
    });
    const scrape = () =>
      call(app.baseUrl, 'POST', '/api/scrape', {
        body: { url: `${fixtures.baseUrl}/article` },
        key: secret,
      });
    expect((await scrape()).status).toBe(200);
    expect((await scrape()).status).toBe(200);
    const third = await scrape();
    expect(third.status).toBe(429);
    expect(third.headers.get('retry-after')).toBeTruthy();

    // A fresh key with a quota of 1: the second request is the quota,
    // not the minute limit, answering with its own code.
    const quota = await createKey(app.baseUrl, {
      name: 'Quota',
      scopes: ['scrape'],
      rateLimitPerMinute: 100,
      monthlyQuota: 1,
    });
    const first = await call(app.baseUrl, 'POST', '/api/scrape', {
      body: { url: `${fixtures.baseUrl}/article` },
      key: quota.secret,
    });
    expect(first.status).toBe(200);
    const second = await call(app.baseUrl, 'POST', '/api/scrape', {
      body: { url: `${fixtures.baseUrl}/article` },
      key: quota.secret,
    });
    expect(second.status).toBe(429);
    expect(second.json.error.code).toBe('QUOTA_EXCEEDED');

    const usage = await call(app.baseUrl, 'GET', `/api/keys/${quota.key.id}/usage`, {
      token: ADMIN,
    });
    expect(usage.status).toBe(200);
    expect(usage.json.total).toBe(1);
    expect(usage.json.month.requests).toBe(1);
    expect(usage.json.days).toHaveLength(1);
    expect(key.id).not.toBe(quota.key.id);
  });

  it('meters usage and stamps last use on the key', async () => {
    const { key, secret } = await createKey(app.baseUrl, {
      name: 'Metered',
      scopes: ['scrape'],
    });
    await call(app.baseUrl, 'POST', '/api/scrape', {
      body: { url: `${fixtures.baseUrl}/article` },
      key: secret,
    });
    const usage = await call(app.baseUrl, 'GET', `/api/keys/${key.id}/usage`, { token: ADMIN });
    expect(usage.json.total).toBe(1);
    const listed = await call(app.baseUrl, 'GET', '/api/keys', { token: ADMIN });
    const found = listed.json.keys.find((entry: any) => entry.id === key.id);
    expect(found.lastUsedAt).not.toBeNull();
  });

  it('lets an admin-read key read the list but never change it', async () => {
    const { secret } = await createKey(app.baseUrl, {
      name: 'Reader',
      scopes: ['admin-read'],
    });
    const listed = await call(app.baseUrl, 'GET', '/api/keys', { key: secret });
    expect(listed.status).toBe(200);
    const create = await call(app.baseUrl, 'POST', '/api/keys', {
      body: { name: 'Sneaky', scopes: ['scrape'] },
      key: secret,
    });
    expect(create.status).toBe(401);
  });
});

describe('the dashboard session', () => {
  it('signs in with the admin token, sets an httpOnly cookie, and the session works as a credential', async () => {
    const signin = await call(app.baseUrl, 'POST', '/api/admin/session', {
      body: { token: ADMIN },
    });
    expect(signin.status).toBe(200);
    const cookie = signin.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('pg_admin=');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    const sessionCookie = cookie.split(';')[0] as string;

    // The session alone authorises a data request, which is what
    // keeps the playground usable with keys required.
    const scraped = await call(app.baseUrl, 'POST', '/api/scrape', {
      body: { url: `${fixtures.baseUrl}/article` },
      cookie: sessionCookie,
    });
    expect(scraped.status).toBe(200);

    // A session based key change needs the dashboard header.
    const noHeader = await call(app.baseUrl, 'POST', '/api/keys', {
      body: { name: 'No header', scopes: ['scrape'] },
      cookie: sessionCookie,
    });
    expect(noHeader.status).toBe(403);
    const withHeader = await call(app.baseUrl, 'POST', '/api/keys', {
      body: { name: 'With header', scopes: ['scrape'] },
      cookie: sessionCookie,
      adminHeader: true,
    });
    expect(withHeader.status).toBe(201);

    const state = await call(app.baseUrl, 'GET', '/api/admin/session', {
      cookie: sessionCookie,
    });
    expect(state.json.signedIn).toBe(true);

    const signout = await call(app.baseUrl, 'DELETE', '/api/admin/session', {
      cookie: sessionCookie,
    });
    expect(signout.status).toBe(200);
    const after = await call(app.baseUrl, 'GET', '/api/admin/session', {
      cookie: sessionCookie,
    });
    expect(after.json.signedIn).toBe(false);
  });

  it('serves the playground with the key field in Settings and the Keys view', async () => {
    const page = await fetch(`${app.baseUrl}/`);
    const html = await page.text();
    // The API key is asked for in Settings, not on the front screen.
    expect(html).not.toContain('id="api-key-input"');
    expect(html).toContain('id="settings-api-key"');
    expect(html).toContain('for="settings-api-key"');
    expect(html).toContain('id="panel-keys"');
    expect(html).toContain('id="settings-admin-token"');
    expect(html).toContain('for="settings-admin-token"');
    const script = await fetch(`${app.baseUrl}/app.js`);
    const js = await script.text();
    expect(js).toContain('pageglean-api-key');
    expect(js).toContain('pageglean-admin-token');
    expect(js).toContain('sessionStorage');
  });

  it('refuses a wrong admin token', async () => {
    const signin = await call(app.baseUrl, 'POST', '/api/admin/session', {
      body: { token: 'not-the-token' },
    });
    expect(signin.status).toBe(401);
  });
});

describe('open mode', () => {
  let openApp: RunningApp;

  beforeAll(async () => {
    openApp = await listenApp(
      testConfig({
        allowPrivateAddresses: true,
        adminToken: ADMIN,
        requireKeys: false,
        dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-keys-open-')),
        rateLimitMax: 100_000,
      }),
    );
  });

  afterAll(async () => {
    await openApp.close();
  });

  it('serves data requests with no key, and still rejects a bad key', async () => {
    const open = await postJson(openApp.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/article`,
    });
    expect(open.status).toBe(200);
    const bad = await call(openApp.baseUrl, 'POST', '/api/scrape', {
      body: { url: `${fixtures.baseUrl}/article` },
      key: `pg-111111111111-${'1'.repeat(64)}`,
    });
    expect(bad.status).toBe(401);
  });
});
