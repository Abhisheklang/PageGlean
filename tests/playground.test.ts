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
  'playground_chromium.py',
);

async function rendererAvailable(): Promise<boolean> {
  try {
    await execFileAsync(RENDERER_PYTHON, ['-c', 'import playwright'], { timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

// The playground in a real browser: the page-pick flow (load the
// fixture product page, click its price element, extract and read the
// known price back through the saved recipe) and the shareable link
// carrying a result reference (open the link fresh and see the stored
// result). The driving script is tests/playground_chromium.py; this
// test only starts the servers and reads its verdict.

let fixtures: FixtureServer;
let app: RunningApp;
let browserReady = false;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-playground-')),
      rendererPython: RENDERER_PYTHON,
    }),
  );
  browserReady = await rendererAvailable();
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('the playground in Chromium', () => {
  it('picks the price from the page and restores a shared result', async (context) => {
    if (!browserReady) {
      context.skip();
      return;
    }
    const { stdout } = await execFileAsync(
      RENDERER_PYTHON,
      [DRIVER, `${app.baseUrl}/`, `${fixtures.baseUrl}/pick-product`, `${fixtures.baseUrl}/article`],
      { timeout: 120_000, env: { ...process.env } },
    );
    const verdict = JSON.parse(stdout.trim().split('\n').pop() ?? '{}') as {
      ok: boolean;
      price?: string;
      error?: string;
    };
    expect(verdict.ok, verdict.error ?? 'driver reported failure').toBe(true);
    expect(verdict.price).toBe('129.95');
  });
});
