import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signPayload, verifySignature } from '../src/webhooks/deliver.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { jobResults, listenApp, postJson, testConfig, waitForJob, type RunningApp } from './helpers.js';

// Webhooks: signed deliveries to a fixture receiver, retries on a
// failing receiver, the delivery record kept with the job and the
// monitor, and a blocked receiver refused at registration.

interface ReceivedHook {
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

interface Receiver {
  baseUrl: string;
  received: ReceivedHook[];
  close: () => Promise<void>;
}

// A receiver that answers the queued statuses in order, then 200.
function startReceiver(statuses: number[] = []): Promise<Receiver> {
  const received: ReceivedHook[] = [];
  const queue = [...statuses];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk as Buffer));
    request.on('end', () => {
      received.push({
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      const status = queue.length > 0 ? (queue.shift() as number) : 200;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        received,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

async function waitForDeliveries(
  baseUrl: string,
  kind: 'crawl' | 'batch',
  id: string,
  timeoutMs = 20_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const results = await jobResults(baseUrl, kind, id);
    if (Array.isArray(results.deliveries) && results.deliveries.length > 0) return results;
    if (Date.now() > deadline) throw new Error('no delivery recorded in time');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const SECRET = 'test-webhook-secret';

let fixtures: FixtureServer;
let app: RunningApp;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-webhooks-')),
    }),
  );
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('job webhooks', () => {
  it('delivers a signed job.completed event and keeps the record with the job', async () => {
    const receiver = await startReceiver();
    try {
      const started = await postJson(app.baseUrl, '/api/batch', {
        urls: [`${fixtures.baseUrl}/article`],
        webhook: { url: `${receiver.baseUrl}/hook`, secret: SECRET },
      });
      expect(started.status).toBe(202);
      const job = await waitForJob(app.baseUrl, 'batch', started.json.id);
      expect(job.status).toBe('done');
      const results = await waitForDeliveries(app.baseUrl, 'batch', started.json.id);
      expect(results.webhook).toEqual({ url: `${receiver.baseUrl}/hook` });
      expect(JSON.stringify(results)).not.toContain(SECRET);
      const delivery = results.deliveries[0];
      expect(delivery.status).toBe('delivered');
      expect(delivery.event).toBe('job.completed');
      expect(delivery.attempts).toBe(1);

      expect(receiver.received).toHaveLength(1);
      const hook = receiver.received[0] as ReceivedHook;
      const signature = String(hook.headers['x-pageglean-signature'] ?? '');
      expect(verifySignature(SECRET, hook.body, signature)).toBe(true);
      expect(verifySignature('the-wrong-secret', hook.body, signature)).toBe(false);
      expect(hook.headers['x-pageglean-event']).toBe('job.completed');
      const payload = JSON.parse(hook.body);
      expect(payload.event).toBe('job.completed');
      expect(payload.data.job.id).toBe(started.json.id);
      expect(payload.data.job.status).toBe('done');
    } finally {
      await receiver.close();
    }
  });

  it('retries a failing receiver and records the attempts', async () => {
    const receiver = await startReceiver([500, 500]);
    try {
      const started = await postJson(app.baseUrl, '/api/batch', {
        urls: [`${fixtures.baseUrl}/article`],
        webhook: { url: `${receiver.baseUrl}/hook`, secret: SECRET },
      });
      const results = await waitForDeliveries(app.baseUrl, 'batch', started.json.id);
      const delivery = results.deliveries[0];
      expect(delivery.status).toBe('delivered');
      expect(delivery.attempts).toBe(3);
      expect(receiver.received).toHaveLength(3);
    } finally {
      await receiver.close();
    }
  });

  it('records a failed delivery after the attempts run out', async () => {
    const receiver = await startReceiver([500, 500, 500, 500]);
    try {
      const started = await postJson(app.baseUrl, '/api/batch', {
        urls: [`${fixtures.baseUrl}/article`],
        webhook: { url: `${receiver.baseUrl}/hook`, secret: SECRET },
      });
      const results = await waitForDeliveries(app.baseUrl, 'batch', started.json.id);
      const delivery = results.deliveries[0];
      expect(delivery.status).toBe('failed');
      expect(delivery.attempts).toBe(3);
      expect(delivery.lastStatus).toBe(500);
    } finally {
      await receiver.close();
    }
  });

  it('refuses a webhook URL the address policy blocks, at registration', async () => {
    const strictApp = await listenApp(
      testConfig({
        allowPrivateAddresses: false,
        rateLimitMax: 100_000,
        dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-webhooks-strict-')),
      }),
    );
    try {
      const receiver = await startReceiver();
      try {
        const refused = await postJson(strictApp.baseUrl, '/api/batch', {
          urls: ['https://example.com/'],
          webhook: { url: `${receiver.baseUrl}/hook`, secret: SECRET },
        });
        expect(refused.status).toBe(400);
        expect(refused.json.error.code).toBe('BLOCKED_ADDRESS');
        expect(receiver.received).toHaveLength(0);
      } finally {
        await receiver.close();
      }
    } finally {
      await strictApp.close();
    }
  });
});

describe('monitor webhooks', () => {
  it('delivers monitor.changed when a check finds a change, and never serves the secret', async () => {
    const receiver = await startReceiver();
    try {
      const created = await postJson(app.baseUrl, '/api/monitors', {
        url: `${fixtures.baseUrl}/watched`,
        intervalMs: 60_000,
        webhook: { url: `${receiver.baseUrl}/hook`, secret: SECRET },
      });
      expect(created.status).toBe(201);
      expect(created.json.monitor.webhook).toEqual({ url: `${receiver.baseUrl}/hook` });
      expect(JSON.stringify(created.json)).not.toContain(SECRET);
      const monitorId: string = created.json.monitor.id;

      const baseline = await postJson(app.baseUrl, `/api/monitors/${monitorId}/check`, {});
      expect(baseline.status).toBe(200);
      expect(receiver.received).toHaveLength(0);

      fixtures.setWatchedVersion(2);
      const changed = await postJson(app.baseUrl, `/api/monitors/${monitorId}/check`, {});
      expect(changed.status).toBe(200);
      expect(changed.json.change.changed).toBe(true);
      expect(receiver.received).toHaveLength(1);
      const hook = receiver.received[0] as ReceivedHook;
      expect(hook.headers['x-pageglean-event']).toBe('monitor.changed');
      expect(verifySignature(SECRET, hook.body, String(hook.headers['x-pageglean-signature'] ?? ''))).toBe(true);

      const read = await fetch(`${app.baseUrl}/api/monitors/${monitorId}`);
      const monitorJson: any = await read.json();
      expect(monitorJson.monitor.deliveries).toHaveLength(1);
      expect(monitorJson.monitor.deliveries[0].status).toBe('delivered');
      expect(JSON.stringify(monitorJson)).not.toContain(SECRET);
    } finally {
      fixtures.setWatchedVersion(1);
      await receiver.close();
    }
  });
});

describe('signature helpers', () => {
  it('signs in the documented sha256= form', () => {
    const signature = signPayload('secret', '{"a":1}');
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifySignature('secret', '{"a":1}', signature)).toBe(true);
    expect(verifySignature('secret', '{"a":2}', signature)).toBe(false);
  });
});
