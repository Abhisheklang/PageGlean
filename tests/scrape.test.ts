import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, type AppConfig } from '../src/config.js';
import { ScrapeError } from '../src/guard/errors.js';
import { ScrapeService } from '../src/scrape/service.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';

const execFileAsync = promisify(execFile);

function testConfig(overrides: Partial<AppConfig>): AppConfig {
  return {
    ...loadConfig({}),
    hostMinIntervalMs: 0,
    rendererPython: process.env.PAGEGLEAN_RENDERER_PYTHON ?? 'python3',
    ...overrides,
  };
}

async function rendererAvailable(python: string): Promise<boolean> {
  try {
    await execFileAsync(python, ['-c', 'import playwright'], { timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

let fixtures: FixtureServer;
let browserReady = false;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  browserReady = await rendererAvailable(process.env.PAGEGLEAN_RENDERER_PYTHON ?? 'python3');
});

afterAll(async () => {
  await fixtures.close();
});

describe('scrape against the fixture server', () => {
  it('scrapes the article with the fetch engine', async () => {
    const service = new ScrapeService(testConfig({ allowPrivateAddresses: true }));
    const result = await service.scrape(`${fixtures.baseUrl}/article`);
    expect(result.engine).toBe('fetch');
    expect(result.status).toBe(200);
    expect(result.title).toBe('The Fixture Times - Gardens of the North');
    expect(result.markdown).toContain('Gardens of the North');
    expect(result.markdown).not.toContain('accept cookies');
    expect(result.quality.escalatedToBrowser).toBe(false);
    expect(result.tokens.markdown).toBeLessThan(result.tokens.rawHtml);
    expect(result.tokens.savedPercent).toBeGreaterThan(0);
    expect(result.warnings).toEqual([]);
  });

  it('keeps tables and code from the table fixture', async () => {
    const service = new ScrapeService(testConfig({ allowPrivateAddresses: true }));
    const result = await service.scrape(`${fixtures.baseUrl}/table`);
    expect(result.markdown).toContain('| Earth | 12742 | 1 |');
    expect(result.markdown).toContain('const totalMoons');
  });

  it('follows a redirect and reports the final URL', async () => {
    const service = new ScrapeService(testConfig({ allowPrivateAddresses: true }));
    const result = await service.scrape(`${fixtures.baseUrl}/redirect`);
    expect(result.finalUrl).toBe(`${fixtures.baseUrl}/article`);
    expect(result.markdown).toContain('Gardens of the North');
  });

  it('escalates to the browser for the JavaScript fixture', async (context) => {
    if (!browserReady) {
      context.skip();
      return;
    }
    const service = new ScrapeService(testConfig({ allowPrivateAddresses: true }));
    const result = await service.scrape(`${fixtures.baseUrl}/js`);
    expect(result.engine).toBe('browser');
    expect(result.quality.escalatedToBrowser).toBe(true);
    expect(result.markdown).toContain('Rendered Late');
    expect(result.markdown).toContain('a browser render can');
  });

  it('refuses the fixture address when private addresses are not allowed', async () => {
    const service = new ScrapeService(testConfig({ allowPrivateAddresses: false }));
    const failure = await service.scrape(`${fixtures.baseUrl}/article`).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ScrapeError);
    expect((failure as ScrapeError).code).toBe('BLOCKED_ADDRESS');
  });
});
