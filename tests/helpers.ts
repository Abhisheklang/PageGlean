import type { Server } from 'node:http';
import { createApp } from '../src/app.js';
import { loadConfig, type AppConfig } from '../src/config.js';

// Shared plumbing for the API test files: a config with the per-host
// wait switched off (the fixture server is local and the tests are not
// measuring politeness) and a helper that serves an app on a loopback
// port.

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return { ...loadConfig({}), hostMinIntervalMs: 0, ...overrides };
}

export interface RunningApp {
  baseUrl: string;
  close: () => Promise<void>;
}

export function listenApp(config: AppConfig): Promise<RunningApp> {
  const app = createApp(config);
  return new Promise((resolve) => {
    const server: Server = app.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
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

export async function postJson(
  baseUrl: string,
  path: string,
  body: unknown,
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

export async function waitForJob(
  baseUrl: string,
  kind: 'crawl' | 'batch',
  id: string,
  timeoutMs = 60_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await fetch(`${baseUrl}/api/${kind}/${id}`);
    const json: any = await response.json();
    if (json.status === 'done' || json.status === 'failed' || json.status === 'cancelled') {
      return json;
    }
    if (Date.now() > deadline) {
      throw new Error(`job ${id} did not finish in time; last state: ${JSON.stringify(json)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function jobResults(
  baseUrl: string,
  kind: 'crawl' | 'batch',
  id: string,
): Promise<any> {
  const response = await fetch(`${baseUrl}/api/${kind}/${id}/results`);
  return response.json();
}
