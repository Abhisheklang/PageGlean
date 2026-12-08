import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { listenApp, testConfig, type RunningApp } from './helpers.js';

const execFileAsync = promisify(execFile);
const RENDERER_PYTHON = process.env.PAGEGLEAN_RENDERER_PYTHON ?? 'python3';
const DRIVER = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'playground_requests.py',
);

async function rendererAvailable(): Promise<boolean> {
  try {
    await execFileAsync(RENDERER_PYTHON, ['-c', 'import playwright'], { timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

// The playground's request regression: for every Play mode, the body
// the form sends is captured in Chromium and must be accepted by the
// API schemas, and the fields in the generated request code must be
// a subset of the fields actually sent. The driving script is
// tests/playground_requests.py; this test starts the servers and
// reads its verdict.

let fixtures: FixtureServer;
let app: RunningApp;
let browserReady = false;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-requests-')),
      rendererPython: RENDERER_PYTHON,
    }),
  );
  browserReady = await rendererAvailable();
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('the playground request regression', () => {
  it('sends schema-valid bodies whose fields cover the snippet', async (context) => {
    if (!browserReady) {
      context.skip();
      return;
    }
    const { stdout } = await execFileAsync(
      RENDERER_PYTHON,
      [DRIVER, app.baseUrl, fixtures.baseUrl],
      { timeout: 300_000, env: { ...process.env } },
    );
    const verdict = JSON.parse(stdout.trim().split('\n').pop() ?? '{}') as {
      ok: boolean;
      error?: string;
    };
    expect(verdict.ok, verdict.error ?? 'driver reported failure').toBe(true);
  });
});
