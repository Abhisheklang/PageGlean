import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { ScrapeError } from '../guard/errors.js';
import { callerOf, visibleToCaller } from '../keys/auth.js';
import type { MonitorService } from '../monitors/service.js';
import { MonitorStore, type Monitor, type Schedule } from '../monitors/store.js';
import { logEvent } from '../security/log.js';
import type { WebhookService } from '../webhooks/deliver.js';
import {
  describeIssues,
  methodNotAllowed,
  rateLimitOrReply,
  requestIdOf,
  sendError,
  type Limiter,
} from './shared.js';

// Monitors and schedules. A monitor watches one URL and records how
// its cleaned content changes between checks; a schedule runs a crawl
// or a monitor check on an interval and keeps a digest of each run.
// Both need the snapshot archive: a check diffs against the previous
// check's stored snapshot.

export const MIN_INTERVAL_MS = 60_000;
export const MAX_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

const urlField = z
  .string()
  .min(1, 'The url field is empty. Send a full web address.')
  .max(4096, 'The url is longer than 4096 characters. Send a shorter address.');

const intervalField = z
  .number()
  .int('intervalMs must be a whole number of milliseconds.')
  .min(MIN_INTERVAL_MS, `intervalMs can be ${MIN_INTERVAL_MS} at the lowest (one minute).`)
  .max(MAX_INTERVAL_MS, `intervalMs can be ${MAX_INTERVAL_MS} at the highest (seven days).`);

const webhookField = z
  .object({
    url: urlField,
    secret: z
      .string()
      .min(8, 'The webhook secret must be at least 8 characters. Choose a longer one.')
      .max(512, 'The webhook secret is longer than 512 characters. Shorten it.'),
  })
  .strict()
  .optional();

const monitorRequest = z
  .object({ url: urlField, intervalMs: intervalField, webhook: webhookField })
  .strict();

// What the API serves for a monitor: everything except the webhook
// secret, which is write-only like a key.
export function publicMonitor(monitor: Monitor): Record<string, unknown> {
  const { webhook, ownerKeyId: _owner, ...rest } = monitor;
  return {
    ...rest,
    ...(webhook ? { webhook: { url: webhook.url } } : {}),
  };
}

// What the API serves for a schedule: the record without its owner,
// the same treatment monitors get.
export function publicSchedule(schedule: Schedule): Record<string, unknown> {
  const { ownerKeyId: _owner, ...rest } = schedule;
  return { ...rest };
}

const scheduleRequest = z
  .object({
    kind: z.enum(['crawl', 'monitor']),
    url: urlField.optional(),
    monitorId: z.string().min(1, 'The monitorId field is empty.').optional(),
    intervalMs: intervalField,
    crawl: z
      .object({
        maxPages: z.number().int().min(1).max(100_000).default(10),
        maxDepth: z.number().int().min(0).max(10).default(2),
        includePatterns: z.array(z.string().max(200)).max(10).default([]),
        excludePatterns: z.array(z.string().max(200)).max(10).default([]),
        allowExternalLinks: z.boolean().default(false),
        goal: z.string().min(1).max(300).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export interface MonitorRoutesDeps {
  monitorService: MonitorService;
  store: MonitorStore;
  snapshotsEnabled: boolean;
  limiter: Limiter;
  webhooks: WebhookService;
}

export function registerMonitorRoutes(app: Express, deps: MonitorRoutesDeps): void {
  const { monitorService, store, snapshotsEnabled, limiter, webhooks } = deps;

  const requireSnapshots = (response: Response): boolean => {
    if (snapshotsEnabled) return true;
    sendError(
      response,
      404,
      'SNAPSHOTS_DISABLED',
      'Monitors and schedules are off because the snapshot archive is turned off on this server (PAGEGLEAN_SNAPSHOTS=0). A check diffs against the previous stored snapshot, so there is nothing to compare without it.',
    );
    return false;
  };

  app.post('/api/monitors', async (request: Request, response: Response, next) => {
    try {
      if (!rateLimitOrReply(limiter, request, response)) return;
      if (!requireSnapshots(response)) return;
      const parsed = monitorRequest.safeParse(request.body);
      if (!parsed.success) {
        throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
      }
      try {
        new URL(parsed.data.url);
      } catch {
        throw new ScrapeError(
          'INVALID_URL',
          'That does not parse as a URL. Send a full web address, for example https://example.com/.',
        );
      }
      if (parsed.data.webhook) await webhooks.assertRegistrable(parsed.data.webhook.url);
      const monitor = await store.createMonitor(
        parsed.data.url,
        parsed.data.intervalMs,
        parsed.data.webhook,
        callerOf(response).keyId,
      );
      logEvent('info', 'monitor_created', { requestId: requestIdOf(response), monitorId: monitor.id });
      response.status(201).json({ monitor: publicMonitor(monitor) });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/monitors', async (_request: Request, response: Response, next) => {
    try {
      const caller = callerOf(response);
      const monitors = (await store.listMonitors()).filter((monitor) =>
        visibleToCaller(caller, monitor.ownerKeyId),
      );
      response.json({ monitors: monitors.map(publicMonitor), count: monitors.length });
    } catch (error) {
      next(error);
    }
  });

  const loadMonitor = async (request: Request, response: Response) => {
    const monitor = await store.getMonitor(String(request.params.id ?? ''));
    if (!monitor || !visibleToCaller(callerOf(response), monitor.ownerKeyId)) {
      sendError(
        response,
        404,
        'MONITOR_NOT_FOUND',
        'No monitor with that ID exists. List monitors with GET /api/monitors.',
      );
      return null;
    }
    return monitor;
  };

  app.get('/api/monitors/:id', async (request: Request, response: Response, next) => {
    try {
      const monitor = await loadMonitor(request, response);
      if (monitor) response.json({ monitor: publicMonitor(monitor) });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/monitors/:id/changes', async (request: Request, response: Response, next) => {
    try {
      const monitor = await loadMonitor(request, response);
      if (!monitor) return;
      const changes = await store.listChanges(monitor.id);
      response.json({ monitorId: monitor.id, changes, count: changes.length });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/monitors/:id/check', async (request: Request, response: Response, next) => {
    try {
      if (!rateLimitOrReply(limiter, request, response)) return;
      if (!requireSnapshots(response)) return;
      const monitor = await loadMonitor(request, response);
      if (!monitor) return;
      const record = await monitorService.runCheck(monitor.id);
      response.json({ change: record });
    } catch (error) {
      next(error);
    }
  });

  app.delete('/api/monitors/:id', async (request: Request, response: Response, next) => {
    try {
      const monitor = await loadMonitor(request, response);
      if (!monitor) return;
      const { schedulesDeleted } = await store.removeMonitor(monitor.id);
      logEvent('info', 'monitor_deleted', { requestId: requestIdOf(response), monitorId: monitor.id });
      response.json({ deleted: true, id: monitor.id, schedulesDeleted });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/schedules', async (request: Request, response: Response, next) => {
    try {
      if (!rateLimitOrReply(limiter, request, response)) return;
      if (!requireSnapshots(response)) return;
      const parsed = scheduleRequest.safeParse(request.body);
      if (!parsed.success) {
        throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
      }
      const { kind, url, monitorId, intervalMs, crawl } = parsed.data;
      if (kind === 'crawl') {
        if (!url) {
          throw new ScrapeError('INVALID_REQUEST', 'A crawl schedule needs a url to start from.');
        }
        try {
          new URL(url);
        } catch {
          throw new ScrapeError(
            'INVALID_URL',
            'That does not parse as a URL. Send a full web address, for example https://example.com/.',
          );
        }
        const schedule = await store.createSchedule({
          kind,
          url,
          intervalMs,
          ownerKeyId: callerOf(response).keyId,
          crawl: {
            maxPages: crawl?.maxPages ?? 10,
            maxDepth: crawl?.maxDepth ?? 2,
            includePatterns: crawl?.includePatterns ?? [],
            excludePatterns: crawl?.excludePatterns ?? [],
            allowExternalLinks: crawl?.allowExternalLinks ?? false,
            ...(crawl?.goal ? { goal: crawl.goal } : {}),
          },
        });
        logEvent('info', 'schedule_created', { requestId: requestIdOf(response), scheduleId: schedule.id, kind });
        response.status(201).json({ schedule: publicSchedule(schedule) });
        return;
      }
      if (!monitorId) {
        throw new ScrapeError('INVALID_REQUEST', 'A monitor schedule needs a monitorId naming the monitor to check.');
      }
      const monitor = await store.getMonitor(monitorId);
      if (!monitor || !visibleToCaller(callerOf(response), monitor.ownerKeyId)) {
        throw new ScrapeError(
          'MONITOR_NOT_FOUND',
          'No monitor with that ID exists. Create one with POST /api/monitors first.',
          404,
        );
      }
      const schedule = await store.createSchedule({
        kind,
        url: monitor.url,
        monitorId,
        intervalMs,
        ownerKeyId: callerOf(response).keyId,
      });
      logEvent('info', 'schedule_created', { requestId: requestIdOf(response), scheduleId: schedule.id, kind });
      response.status(201).json({ schedule: publicSchedule(schedule) });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/schedules', async (_request: Request, response: Response, next) => {
    try {
      const caller = callerOf(response);
      const schedules = (await store.listSchedules()).filter((schedule) =>
        visibleToCaller(caller, schedule.ownerKeyId),
      );
      response.json({ schedules: schedules.map(publicSchedule), count: schedules.length });
    } catch (error) {
      next(error);
    }
  });

  const loadSchedule = async (request: Request, response: Response) => {
    const schedule = await store.getSchedule(String(request.params.id ?? ''));
    if (!schedule || !visibleToCaller(callerOf(response), schedule.ownerKeyId)) {
      sendError(
        response,
        404,
        'SCHEDULE_NOT_FOUND',
        'No schedule with that ID exists. List schedules with GET /api/schedules.',
      );
      return null;
    }
    return schedule;
  };

  app.get('/api/schedules/:id', async (request: Request, response: Response, next) => {
    try {
      const schedule = await loadSchedule(request, response);
      if (schedule) response.json({ schedule: publicSchedule(schedule) });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/schedules/:id/run', async (request: Request, response: Response, next) => {
    try {
      if (!rateLimitOrReply(limiter, request, response)) return;
      if (!requireSnapshots(response)) return;
      const schedule = await loadSchedule(request, response);
      if (!schedule) return;
      const updated = await monitorService.runSchedule(schedule.id);
      response.json({ schedule: publicSchedule(updated) });
    } catch (error) {
      next(error);
    }
  });

  app.delete('/api/schedules/:id', async (request: Request, response: Response, next) => {
    try {
      const schedule = await loadSchedule(request, response);
      if (!schedule) return;
      await store.removeSchedule(schedule.id);
      logEvent('info', 'schedule_deleted', { requestId: requestIdOf(response), scheduleId: schedule.id });
      response.json({ deleted: true, id: schedule.id });
    } catch (error) {
      next(error);
    }
  });

  app.all('/api/monitors', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET, POST', ''),
  );
  app.all('/api/monitors/:id', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET, DELETE', ''),
  );
  app.all('/api/schedules', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET, POST', ''),
  );
  app.all('/api/schedules/:id', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET, DELETE', ''),
  );
}
