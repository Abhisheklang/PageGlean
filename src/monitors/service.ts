import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config.js';
import { runCrawl } from '../crawl/crawler.js';
import { ScrapeError } from '../guard/errors.js';
import { JobRunner, JobStore } from '../jobs/store.js';
import type { ScrapeService } from '../scrape/service.js';
import { logEvent } from '../security/log.js';
import type { SnapshotStore } from '../snapshots/store.js';
import type { WebhookService } from '../webhooks/deliver.js';
import { diffMarkdown, summariseDiff } from './diff.js';
import { MonitorStore, type ChangeRecord, type Monitor, type Schedule } from './store.js';

// Runs monitor checks and scheduled work. One in-process timer wakes
// every few seconds and runs whatever is due. Monitors and schedules
// are read from the data directory on every tick, so a restart picks
// them up again: checks pause while the server is down and resume when
// it starts, which the README states plainly.

export interface MonitorServiceDeps {
  config: AppConfig;
  scrapeService: ScrapeService;
  snapshots: SnapshotStore | null;
  store: MonitorStore;
  jobStore: JobStore;
  jobRunner: JobRunner;
  webhooks?: WebhookService;
}

const EMPTY_DIFF = {
  changed: false,
  titleChanged: false,
  headingsAdded: [] as string[],
  headingsRemoved: [] as string[],
  paragraphsAdded: 0,
  paragraphsRemoved: 0,
  paragraphsChanged: 0,
};

export class MonitorService {
  private timer: NodeJS.Timeout | null = null;
  private readonly checking = new Set<string>();
  private readonly runningSchedules = new Set<string>();

  constructor(private readonly deps: MonitorServiceDeps) {}

  start(): void {
    if (this.timer) return;
    const tickMs = Math.max(250, this.deps.config.monitorTickMs);
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        logEvent('error', 'monitor_tick_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, tickMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    const now = Date.now();
    for (const monitor of await this.deps.store.listMonitors()) {
      // A monitor that has never been checked is due one interval
      // after it was created, the same rule schedules use, so the
      // timer never races a check run by hand right after creation.
      const last = monitor.lastCheckedAt
        ? Date.parse(monitor.lastCheckedAt)
        : Date.parse(monitor.createdAt);
      if (now - last >= monitor.intervalMs) {
        void this.runCheck(monitor.id).catch(() => undefined);
      }
    }
    for (const schedule of await this.deps.store.listSchedules()) {
      const last = schedule.lastRunAt ? Date.parse(schedule.lastRunAt) : Date.parse(schedule.createdAt);
      if (now - last >= schedule.intervalMs) {
        void this.runSchedule(schedule.id).catch(() => undefined);
      }
    }
  }

  // One check of one monitor: scrape the page, diff its cleaned
  // markdown structure against the previous check's snapshot, and
  // store the change record. The first check only sets the baseline.
  async runCheck(monitorId: string): Promise<ChangeRecord> {
    if (this.checking.has(monitorId)) {
      throw new ScrapeError('CHECK_IN_PROGRESS', 'A check of this monitor is already running. Wait for it to finish.', 409);
    }
    // Claim the monitor before the first await: claiming after it let
    // two checks started together both pass the guard above and both
    // record a change.
    this.checking.add(monitorId);
    try {
      const monitor = await this.deps.store.getMonitor(monitorId);
      if (!monitor) {
        throw new ScrapeError('MONITOR_NOT_FOUND', 'No monitor with that ID exists. List monitors with GET /api/monitors.', 404);
      }
      return await this.checkNow(monitor);
    } finally {
      this.checking.delete(monitorId);
    }
  }

  private async checkNow(monitor: Monitor): Promise<ChangeRecord> {
    const checkedAt = new Date().toISOString();
    const base: ChangeRecord = {
      ...EMPTY_DIFF,
      headingsAdded: [],
      headingsRemoved: [],
      id: randomUUID(),
      monitorId: monitor.id,
      checkedAt,
      snapshotId: null,
      previousSnapshotId: monitor.lastSnapshotId,
    };
    let result;
    try {
      result = await this.deps.scrapeService.scrape(monitor.url, {
        ownerKeyId: monitor.ownerKeyId ?? null,
      });
    } catch (error) {
      const record: ChangeRecord = {
        ...base,
        error: error instanceof Error ? error.message : String(error),
      };
      await this.deps.store.recordCheck(monitor.id, record);
      return record;
    }
    base.snapshotId = result.snapshotId ?? null;
    if (!monitor.lastSnapshotId || !this.deps.snapshots) {
      const record: ChangeRecord = { ...base, baseline: true };
      await this.deps.store.recordCheck(monitor.id, record);
      return record;
    }
    const previous = await this.deps.snapshots.get(monitor.lastSnapshotId);
    if (!previous) {
      const record: ChangeRecord = { ...base, baseline: true };
      await this.deps.store.recordCheck(monitor.id, record);
      return record;
    }
    // The stored snapshot does not carry the page title separately;
    // the title is the markdown's first level-one heading when the
    // converter produced one, so the title comparison uses that on
    // the previous side to stay honest.
    const previousTitle = previous.markdown.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? null;
    const diff = diffMarkdown(
      { title: previousTitle, markdown: previous.markdown },
      { title: result.title, markdown: result.markdown },
    );
    const record: ChangeRecord = { ...base, ...diff };
    await this.deps.store.recordCheck(monitor.id, record);
    logEvent('info', 'monitor_check_completed', {
      monitorId: monitor.id,
      changed: record.changed,
    });
    // A detected change is the monitor's webhook moment. The
    // delivery record is kept with the monitor; a failed delivery
    // never fails the check itself.
    if (record.changed && monitor.webhook && this.deps.webhooks) {
      try {
        const delivery = await this.deps.webhooks.deliver(monitor.webhook, 'monitor.changed', {
          monitor: { id: monitor.id, url: monitor.url },
          change: record,
        });
        await this.deps.store.recordDelivery(monitor.id, delivery);
      } catch (error) {
        logEvent('error', 'monitor_webhook_error', {
          monitorId: monitor.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return record;
  }

  // Runs one schedule now: a crawl schedule starts a crawl job through
  // the ordinary job machinery; a monitor schedule runs its monitor's
  // check. Either way the run is counted, stamped, and given a digest.
  async runSchedule(scheduleId: string): Promise<Schedule> {
    if (this.runningSchedules.has(scheduleId)) {
      throw new ScrapeError('SCHEDULE_IN_PROGRESS', 'This schedule is already running. Wait for it to finish.', 409);
    }
    // Claim before the first await, as in runCheck.
    this.runningSchedules.add(scheduleId);
    try {
      const schedule = await this.deps.store.getSchedule(scheduleId);
      if (!schedule) {
        throw new ScrapeError('SCHEDULE_NOT_FOUND', 'No schedule with that ID exists. List schedules with GET /api/schedules.', 404);
      }
      const startedAt = new Date().toISOString();
      const updated = await this.deps.store.updateSchedule(scheduleId, {
        lastRunAt: startedAt,
        runs: schedule.runs + 1,
      });
      if (schedule.kind === 'monitor' && schedule.monitorId) {
        const since = schedule.lastRunAt;
        const record = await this.runCheck(schedule.monitorId);
        const changes = await this.deps.store.listChanges(schedule.monitorId);
        const inWindow = since
          ? changes.filter((change) => change.checkedAt > since)
          : [record];
        const changedCount = inWindow.filter((change) => change.changed).length;
        const digest =
          inWindow.length === 0
            ? 'No checks ran since the previous run.'
            : changedCount === 0
              ? `Checked ${schedule.url}: no changes since the previous run.`
              : `Checked ${schedule.url}: ${summariseDiff(record)}`;
        await this.deps.store.updateSchedule(scheduleId, { lastDigest: digest });
      } else if (schedule.kind === 'crawl' && schedule.crawl) {
        const crawlOptions = schedule.crawl;
        const job = this.deps.jobStore.create('crawl', schedule.url, {
          ownerKeyId: schedule.ownerKeyId ?? null,
        });
        const submitted = this.deps.jobRunner.submit(job, async (running) => {
          await runCrawl(running, this.deps.scrapeService, this.deps.config, schedule.url, {
            ...crawlOptions,
            // The operator cap binds scheduled crawls the same way
            // it binds crawls started over the API.
            maxPages: Math.min(crawlOptions.maxPages, this.deps.config.crawlMaxPages),
          });
          await this.deps.store.updateSchedule(scheduleId, {
            lastDigest:
              `Crawl of ${schedule.url} finished: ${running.pages.length} pages, ` +
              `${running.failures.length} failures.${running.note ? ` ${running.note}` : ''}`,
          });
        });
        if (!submitted) {
          await this.deps.store.updateSchedule(scheduleId, {
            lastDigest: 'The scheduled crawl was not started because too many jobs were already running or waiting.',
          });
        } else {
          await this.deps.store.updateSchedule(scheduleId, { lastJobId: job.id });
        }
      }
      return (await this.deps.store.getSchedule(scheduleId)) ?? (updated as Schedule);
    } finally {
      this.runningSchedules.delete(scheduleId);
    }
  }
}
