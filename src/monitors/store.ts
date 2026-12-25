import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { WebhookConfig, WebhookDelivery } from '../webhooks/deliver.js';
import type { MarkdownDiff } from './diff.js';

// Monitors and schedules, persisted as JSON files in the data
// directory alongside the snapshot archive and the recipes. A monitor
// watches one URL; a schedule runs a crawl or a monitor check on an
// interval. Change records are kept per monitor, newest last, capped
// so a long-running watch cannot grow the file without bound.

export interface Monitor {
  id: string;
  url: string;
  intervalMs: number;
  createdAt: string;
  lastCheckedAt: string | null;
  lastSnapshotId: string | null;
  checks: number;
  // The webhook registered with the monitor, if any, and the newest
  // delivery records for it. Older monitors stored before webhooks
  // existed have neither field; readers treat both as absent.
  webhook?: WebhookConfig;
  deliveries?: WebhookDelivery[];
  // The API key that created the monitor, when one did. Kept from
  // other key holders by the routes; older monitors have no field
  // and are treated as unowned.
  ownerKeyId?: string | null;
}

const MAX_DELIVERIES_PER_MONITOR = 20;

export interface ChangeRecord extends MarkdownDiff {
  id: string;
  monitorId: string;
  checkedAt: string;
  snapshotId: string | null;
  previousSnapshotId: string | null;
  // Set on the first check, which establishes the baseline and so by
  // definition reports no changes.
  baseline?: boolean;
  error?: string;
}

export interface ScheduleCrawlOptions {
  maxPages: number;
  maxDepth: number;
  includePatterns: string[];
  excludePatterns: string[];
  allowExternalLinks: boolean;
  goal?: string;
}

export interface Schedule {
  id: string;
  kind: 'crawl' | 'monitor';
  // For crawl schedules: the seed URL. For monitor schedules: the
  // watched URL, copied from the monitor for display.
  url: string;
  monitorId?: string;
  crawl?: ScheduleCrawlOptions;
  intervalMs: number;
  createdAt: string;
  lastRunAt: string | null;
  lastJobId?: string;
  runs: number;
  lastDigest: string | null;
  // The API key that created the schedule, when one did. Same rule
  // as monitors: kept from other key holders by the routes.
  ownerKeyId?: string | null;
}

const MAX_CHANGES_PER_MONITOR = 100;

interface MonitorFile {
  monitors: Monitor[];
  changes: ChangeRecord[];
}

interface ScheduleFile {
  schedules: Schedule[];
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(file, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(temporary, file);
}

export class MonitorStore {
  private readonly monitorsFile: string;
  private readonly schedulesFile: string;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.monitorsFile = path.join(dataDir, 'monitors.json');
    this.schedulesFile = path.join(dataDir, 'schedules.json');
  }

  // Serialises writes so two checks finishing together cannot
  // interleave a read-modify-write of the same file.
  private async update<T>(file: string, fallback: T, mutate: (data: T) => void): Promise<T> {
    let result: T = fallback;
    const run = async (): Promise<void> => {
      const data = await readJson<T>(file, fallback);
      mutate(data);
      result = data;
      await writeJson(file, data);
    };
    this.writeChain = this.writeChain.then(run, run);
    await this.writeChain;
    return result;
  }

  async listMonitors(): Promise<Monitor[]> {
    const data = await readJson<MonitorFile>(this.monitorsFile, { monitors: [], changes: [] });
    return data.monitors;
  }

  async getMonitor(id: string): Promise<Monitor | null> {
    const all = await this.listMonitors();
    return all.find((monitor) => monitor.id === id) ?? null;
  }

  async createMonitor(
    url: string,
    intervalMs: number,
    webhook?: WebhookConfig,
    ownerKeyId?: string | null,
  ): Promise<Monitor> {
    const monitor: Monitor = {
      id: randomUUID(),
      url,
      intervalMs,
      ownerKeyId: ownerKeyId ?? null,
      createdAt: new Date().toISOString(),
      lastCheckedAt: null,
      lastSnapshotId: null,
      checks: 0,
      ...(webhook ? { webhook, deliveries: [] } : {}),
    };
    await this.update<MonitorFile>(this.monitorsFile, { monitors: [], changes: [] }, (data) => {
      data.monitors.push(monitor);
    });
    return monitor;
  }

  // Keeps the record of one webhook delivery with the monitor,
  // trimmed to the newest MAX_DELIVERIES_PER_MONITOR.
  async recordDelivery(monitorId: string, delivery: WebhookDelivery): Promise<void> {
    await this.update<MonitorFile>(this.monitorsFile, { monitors: [], changes: [] }, (data) => {
      const monitor = data.monitors.find((entry) => entry.id === monitorId);
      if (!monitor) return;
      const deliveries = [...(monitor.deliveries ?? []), delivery];
      monitor.deliveries = deliveries.slice(-MAX_DELIVERIES_PER_MONITOR);
    });
  }

  // Deleting a monitor also deletes the schedules that check it:
  // left behind, they would keep pointing at a monitor that no
  // longer exists. Returns how many schedules went with it.
  async removeMonitor(id: string): Promise<{ removed: boolean; schedulesDeleted: number }> {
    let removed = false;
    await this.update<MonitorFile>(this.monitorsFile, { monitors: [], changes: [] }, (data) => {
      const before = data.monitors.length;
      data.monitors = data.monitors.filter((monitor) => monitor.id !== id);
      removed = data.monitors.length !== before;
      if (removed) data.changes = data.changes.filter((change) => change.monitorId !== id);
    });
    let schedulesDeleted = 0;
    if (removed) {
      await this.update<ScheduleFile>(this.schedulesFile, { schedules: [] }, (data) => {
        const before = data.schedules.length;
        data.schedules = data.schedules.filter(
          (schedule) => !(schedule.kind === 'monitor' && schedule.monitorId === id),
        );
        schedulesDeleted = before - data.schedules.length;
      });
    }
    return { removed, schedulesDeleted };
  }

  // Records one finished check: updates the monitor and appends the
  // change record, trimming the monitor's history to the newest
  // MAX_CHANGES_PER_MONITOR records.
  async recordCheck(monitorId: string, record: ChangeRecord): Promise<Monitor | null> {
    let updated: Monitor | null = null;
    await this.update<MonitorFile>(this.monitorsFile, { monitors: [], changes: [] }, (data) => {
      const monitor = data.monitors.find((entry) => entry.id === monitorId);
      if (!monitor) return;
      monitor.lastCheckedAt = record.checkedAt;
      monitor.checks += 1;
      if (record.snapshotId) monitor.lastSnapshotId = record.snapshotId;
      data.changes.push(record);
      const own = data.changes.filter((change) => change.monitorId === monitorId);
      if (own.length > MAX_CHANGES_PER_MONITOR) {
        const drop = new Set(own.slice(0, own.length - MAX_CHANGES_PER_MONITOR).map((c) => c.id));
        data.changes = data.changes.filter((change) => !drop.has(change.id));
      }
      updated = monitor;
    });
    return updated;
  }

  async listChanges(monitorId: string): Promise<ChangeRecord[]> {
    const data = await readJson<MonitorFile>(this.monitorsFile, { monitors: [], changes: [] });
    return data.changes.filter((change) => change.monitorId === monitorId);
  }

  async listSchedules(): Promise<Schedule[]> {
    const data = await readJson<ScheduleFile>(this.schedulesFile, { schedules: [] });
    return data.schedules;
  }

  async getSchedule(id: string): Promise<Schedule | null> {
    const all = await this.listSchedules();
    return all.find((schedule) => schedule.id === id) ?? null;
  }

  async createSchedule(schedule: Omit<Schedule, 'id' | 'createdAt' | 'lastRunAt' | 'runs' | 'lastDigest'>): Promise<Schedule> {
    const created: Schedule = {
      ...schedule,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      lastRunAt: null,
      runs: 0,
      lastDigest: null,
    };
    await this.update<ScheduleFile>(this.schedulesFile, { schedules: [] }, (data) => {
      data.schedules.push(created);
    });
    return created;
  }

  async updateSchedule(id: string, patch: Partial<Schedule>): Promise<Schedule | null> {
    let updated: Schedule | null = null;
    await this.update<ScheduleFile>(this.schedulesFile, { schedules: [] }, (data) => {
      const schedule = data.schedules.find((entry) => entry.id === id);
      if (!schedule) return;
      Object.assign(schedule, patch);
      updated = schedule;
    });
    return updated;
  }

  async removeSchedule(id: string): Promise<boolean> {
    let removed = false;
    await this.update<ScheduleFile>(this.schedulesFile, { schedules: [] }, (data) => {
      const before = data.schedules.length;
      data.schedules = data.schedules.filter((schedule) => schedule.id !== id);
      removed = data.schedules.length !== before;
    });
    return removed;
  }
}
