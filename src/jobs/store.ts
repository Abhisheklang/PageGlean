import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { WebhookConfig, WebhookDelivery } from '../webhooks/deliver.js';

// Jobs are the crawl and batch machinery. A job is created by a POST,
// runs in the background, and is read back through its status and results
// endpoints. When the store is given a data directory, every job is also
// written to jobs.json in that directory (atomically, through a
// temporary file and a rename, with owner-only permissions because a
// job can carry a webhook secret), and the file is read back when the
// server starts again: finished jobs keep their results, and jobs that
// were queued, running or paused resume from their saved frontier or
// batch position instead of starting over. One server process per data
// directory is assumed, as it already is for the snapshot archive and
// the monitor store. Two bounds keep the store in check: a job is
// dropped once it has been finished for longer than the configured
// time to live, and the store keeps at most the configured number of
// jobs, dropping the oldest finished ones first. A running, queued or
// paused job is never dropped.

export type JobKind = 'crawl' | 'batch';
export type JobStatus = 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled';

export interface JobPage {
  url: string;
  finalUrl: string;
  status: number;
  title: string | null;
  markdown: string;
  snapshotId?: string;
  // Set on crawl pages when the crawl was given a goal: the page's
  // relevance score for that goal, from 0 to 1.
  relevanceScore?: number;
  // Set on crawl pages when the crawl was asked to auto-tag: the
  // page's tags, from the deterministic method in crawl/tags.ts. The
  // same tags are written onto the page's snapshot metadata.
  tags?: string[];
}

export interface JobFailure {
  url: string;
  code: string;
  error: string;
  status?: number;
}

// One URL waiting in a crawl frontier, in the shape the frontier is
// saved in. The crawler owns the meaning of each field; the store only
// carries the record across a pause or a restart.
export interface FrontierEntryState {
  url: string;
  depth: number;
  priority: number;
  anchorText: string;
  seq: number;
  // How many already-read pages linked to this URL. Best-first and
  // adaptive crawls use it as one relevance signal.
  indegree: number;
}

// The resumable state of a crawl: the waiting frontier, the pages in
// flight when the state was saved (they are queued again on resume,
// unless their result was already recorded), every URL taken in so
// far, and the counters the budgets run on.
export interface CrawlFrontierState {
  queue: FrontierEntryState[];
  inFlight: FrontierEntryState[];
  visited: string[];
  seq: number;
  seeded: boolean;
  discoveryCapped: boolean;
  pathCounts: Record<string, number>;
  skippedByPathBudget: number;
  // Active crawl time banked by earlier segments, so a duration
  // budget measures work done, not time spent paused or stopped.
  elapsedMs: number;
  // The newest page relevance scores, for the adaptive strategy's
  // stopping rule.
  recentScores: number[];
}

// What a job was asked to do, kept so the job can be resumed after a
// pause or a restart without the caller sending the request again.
// The crawl options are stored as plain JSON; the route that resumes
// the job casts them back to the crawler's option type.
export type JobRequest =
  | { kind: 'crawl'; url: string; options: Record<string, unknown> }
  | {
      kind: 'batch';
      urls: string[];
      budget?: { maxTokens?: number; maxDurationMs?: number };
    };

export interface Job {
  id: string;
  kind: JobKind;
  status: JobStatus;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  // The crawl seed, or the first batch URL's host, for display.
  seedUrl?: string;
  // URLs found so far: for a crawl, every unique URL the crawl has taken
  // in (seed, sitemap and discovered links); for a batch, the input size.
  totalDiscovered: number;
  pages: JobPage[];
  failures: JobFailure[];
  // Set when the job stopped early for a reason worth telling the caller,
  // for example the page limit or a cancellation.
  note?: string;
  // Set when a budget cap stopped the job: which cap it was
  // ('maxPages', 'maxTokens' or 'maxDurationMs'). The job still ends as
  // done, with the partial results it gathered kept.
  budgetReached?: string;
  // Estimated tokens of markdown the job has produced so far, counted
  // against a maxTokens budget.
  tokensSpent?: number;
  cancelRequested: boolean;
  // Set by the pause endpoint. The job body notices between pages,
  // saves its frontier and stops; the job then sits in 'paused' until
  // the resume endpoint submits it again.
  pauseRequested: boolean;
  // The request that created the job, for pause/resume and for
  // resuming after a restart. Jobs created by internal callers that
  // do not set it cannot resume; a restart marks them failed with a
  // note saying so.
  request?: JobRequest;
  // A crawl's saved frontier, updated as the crawl runs.
  frontier?: CrawlFrontierState;
  // A batch's next input position, updated as the batch runs.
  batchIndex?: number;
  // A batch's active time banked by earlier segments, so its duration
  // budget measures work done across pauses and restarts.
  batchElapsedMs?: number;
  // How many times the job has been resumed after a pause or restart.
  resumedCount?: number;
  // The webhook registered with the job, if any, and the record of
  // what was delivered to it when the job finished.
  webhook?: WebhookConfig;
  deliveries: WebhookDelivery[];
  // The API key that created the job, when one did. Jobs created
  // without a key (open mode, or by the operator's session) carry
  // null. The routes read it back with visibleToCaller: a key holder
  // can read and cancel their own jobs, never another key's.
  ownerKeyId: string | null;
}

export interface JobSummary {
  id: string;
  kind: JobKind;
  status: JobStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  seedUrl?: string;
  progress: {
    discovered: number;
    completed: number;
    succeeded: number;
    failed: number;
    // URLs still waiting in a crawl frontier, when one is saved.
    queued?: number;
  };
  note?: string;
  budgetReached?: string;
  tokensSpent?: number;
  resumedCount?: number;
}

function toIso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

export function summarizeJob(job: Job): JobSummary {
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    createdAt: new Date(job.createdAt).toISOString(),
    startedAt: toIso(job.startedAt),
    finishedAt: toIso(job.finishedAt),
    ...(job.seedUrl ? { seedUrl: job.seedUrl } : {}),
    progress: {
      discovered: job.totalDiscovered,
      completed: job.pages.length + job.failures.length,
      succeeded: job.pages.length,
      failed: job.failures.length,
      ...(job.frontier ? { queued: job.frontier.queue.length } : {}),
    },
    ...(job.note ? { note: job.note } : {}),
    ...(job.budgetReached ? { budgetReached: job.budgetReached } : {}),
    ...(job.tokensSpent !== undefined ? { tokensSpent: job.tokensSpent } : {}),
    ...(job.resumedCount ? { resumedCount: job.resumedCount } : {}),
  };
}

export interface JobStoreOptions {
  // When set, jobs persist to jobs.json inside this directory and are
  // loaded back on construction.
  persistDir?: string;
  // The largest jobs.json the store writes. Past it, the oldest
  // finished jobs are left out of the file (they stay readable until
  // the process ends) so one huge crawl cannot grow the file without
  // bound. Unfinished jobs are always written.
  maxPersistBytes?: number;
}

const DEFAULT_MAX_PERSIST_BYTES = 64 * 1024 * 1024;
// Writes are coalesced over this window: a crawl checkpointing after
// every page produces at most one file write per window, and a crash
// loses at most the last window, whose in-flight pages the saved
// frontier still names and resume queues again.
const PERSIST_DEBOUNCE_MS = 25;

interface JobsFile {
  version: 1;
  jobs: Job[];
}

function isJobRecord(value: unknown): value is Job {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    (record.kind === 'crawl' || record.kind === 'batch') &&
    typeof record.status === 'string' &&
    Array.isArray(record.pages) &&
    Array.isArray(record.failures)
  );
}

export class JobStore {
  private readonly jobs = new Map<string, Job>();
  private readonly persistFile: string | null;
  private readonly maxPersistBytes: number;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private persistCounter = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly maxJobs: number,
    options: JobStoreOptions = {},
  ) {
    this.persistFile = options.persistDir ? path.join(options.persistDir, 'jobs.json') : null;
    this.maxPersistBytes = options.maxPersistBytes ?? DEFAULT_MAX_PERSIST_BYTES;
    if (this.persistFile) this.load();
  }

  // Reads jobs.json back. A missing or unreadable file starts the
  // store empty: a corrupt jobs file must not stop the server, and
  // the next write replaces it. Jobs that were mid-flight keep their
  // status; the app layer resumes the ones carrying a saved request
  // and fails the rest honestly.
  private load(): void {
    // Clear temporary files a killed write left behind. The rename
    // is what publishes a write, so a leftover temporary was never
    // the state and is safe to remove.
    try {
      const dir = path.dirname(this.persistFile as string);
      for (const name of readdirSync(dir)) {
        if (name.startsWith('jobs.json.tmp-')) {
          try {
            unlinkSync(path.join(dir, name));
          } catch {
            // Another process may be writing; leave it.
          }
        }
      }
    } catch {
      // No data directory yet.
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.persistFile as string, 'utf8'));
    } catch {
      return;
    }
    const records =
      typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as JobsFile).jobs)
        ? (parsed as JobsFile).jobs
        : [];
    for (const record of records) {
      if (!isJobRecord(record)) continue;
      const job: Job = {
        ...record,
        cancelRequested: record.cancelRequested === true,
        pauseRequested: record.pauseRequested === true,
        deliveries: Array.isArray(record.deliveries) ? record.deliveries : [],
        ownerKeyId: record.ownerKeyId ?? null,
        totalDiscovered: record.totalDiscovered ?? 0,
      };
      if (job.cancelRequested && job.finishedAt === null) {
        job.status = 'cancelled';
        job.finishedAt = Date.now();
        job.note = job.note ?? 'The job was cancelled.';
      }
      this.jobs.set(job.id, job);
    }
    this.sweep();
  }

  // Marks the store changed and schedules a coalesced write. Every
  // mutation that matters across a restart (creation, a page landing,
  // a frontier checkpoint, a status change) calls this; the write
  // itself is one atomic rename of the whole file.
  touch(): void {
    if (!this.persistFile || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistChain = this.persistChain.then(() => this.writeFile()).catch(() => undefined);
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref?.();
  }

  // Writes any pending state now and waits for it. Tests and shutdown
  // paths use it; the running server relies on touch().
  async flush(): Promise<void> {
    if (!this.persistFile) return;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.persistChain = this.persistChain.then(() => this.writeFile()).catch(() => undefined);
    await this.persistChain;
  }

  // The synchronous twin of flush, for a process-exit handler that
  // cannot await.
  flushSync(): void {
    if (!this.persistFile) return;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    try {
      mkdirSync(path.dirname(this.persistFile), { recursive: true });
      const temporary = `${this.persistFile}.tmp-${process.pid}-${this.persistCounter++}`;
      writeFileSync(temporary, this.serialise(), { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, this.persistFile);
    } catch {
      // A failed final write leaves the previous file in place; the
      // in-flight pages it names are queued again on the next start.
    }
  }

  private serialise(): string {
    const all = [...this.jobs.values()].sort((a, b) => a.createdAt - b.createdAt);
    const text = JSON.stringify({ version: 1, jobs: all } satisfies JobsFile);
    if (Buffer.byteLength(text, 'utf8') <= this.maxPersistBytes) return text;
    // Over the cap: keep every unfinished job and the newest finished
    // ones that fit, dropping the oldest finished first.
    const unfinished = all.filter((job) => job.finishedAt === null);
    const finishedNewestFirst = all
      .filter((job) => job.finishedAt !== null)
      .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
    const kept: Job[] = [...unfinished];
    for (const job of finishedNewestFirst) {
      const candidate = JSON.stringify({ version: 1, jobs: [...kept, job] } satisfies JobsFile);
      if (Buffer.byteLength(candidate, 'utf8') > this.maxPersistBytes) break;
      kept.push(job);
    }
    kept.sort((a, b) => a.createdAt - b.createdAt);
    return JSON.stringify({ version: 1, jobs: kept } satisfies JobsFile);
  }

  private async writeFile(): Promise<void> {
    const file = this.persistFile as string;
    await mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp-${process.pid}-${this.persistCounter++}`;
    await writeFile(temporary, this.serialise(), { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, file);
  }

  create(
    kind: JobKind,
    seedUrl?: string,
    extras: { webhook?: WebhookConfig; ownerKeyId?: string | null; request?: JobRequest } = {},
  ): Job {
    this.sweep();
    const job: Job = {
      id: randomUUID(),
      kind,
      status: 'queued',
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      ...(seedUrl ? { seedUrl } : {}),
      totalDiscovered: 0,
      pages: [],
      failures: [],
      cancelRequested: false,
      pauseRequested: false,
      deliveries: [],
      ownerKeyId: extras.ownerKeyId ?? null,
      ...(extras.webhook ? { webhook: extras.webhook } : {}),
      ...(extras.request ? { request: extras.request } : {}),
    };
    this.jobs.set(job.id, job);
    this.touch();
    return job;
  }

  get(id: string, kind?: JobKind): Job | undefined {
    this.sweep();
    const job = this.jobs.get(id);
    if (!job) return undefined;
    if (kind && job.kind !== kind) return undefined;
    return job;
  }

  // Every job still held, newest first: the list behind
  // GET /api/jobs and the playground's Jobs view.
  list(): Job[] {
    this.sweep();
    return [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  // Jobs a restart left unfinished and resumable: queued, running or
  // paused, carrying the request that created them, and not asked to
  // cancel. Oldest first, so they resume in creation order.
  resumableJobs(): Job[] {
    return [...this.jobs.values()]
      .filter(
        (job) =>
          (job.status === 'queued' || job.status === 'running' || job.status === 'paused') &&
          job.request !== undefined &&
          !job.cancelRequested,
      )
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  // Jobs a restart left unfinished with no saved request to resume
  // from. The app layer marks them failed so they do not sit in
  // 'running' for ever.
  strandedJobs(): Job[] {
    return [...this.jobs.values()].filter(
      (job) =>
        (job.status === 'queued' || job.status === 'running' || job.status === 'paused') &&
        job.request === undefined &&
        !job.cancelRequested,
    );
  }

  // Asks a queued or running job to stop. Returns false when the job is
  // unknown or already finished. A paused job has no body running to
  // notice the request, so it is cancelled on the spot.
  requestCancel(id: string, kind?: JobKind): boolean {
    const job = this.get(id, kind);
    if (!job) return false;
    if (job.status === 'paused') {
      job.cancelRequested = true;
      job.pauseRequested = false;
      job.status = 'cancelled';
      job.finishedAt = Date.now();
      job.note = 'The job was cancelled while paused.';
      this.touch();
      return true;
    }
    if (job.status === 'queued' || job.status === 'running') {
      job.cancelRequested = true;
      this.touch();
      return true;
    }
    return false;
  }

  // Asks a queued or running job to pause between pages. Returns
  // false when the job is unknown, finished or already paused.
  requestPause(id: string, kind?: JobKind): boolean {
    const job = this.get(id, kind);
    if (!job) return false;
    if (job.status === 'queued' || job.status === 'running') {
      job.pauseRequested = true;
      this.touch();
      return true;
    }
    return false;
  }

  get size(): number {
    return this.jobs.size;
  }

  // Drops expired finished jobs, then the oldest finished jobs while the
  // store is over its cap. Running, queued and paused jobs are never
  // dropped.
  sweep(now: number = Date.now()): void {
    let dropped = false;
    for (const [id, job] of this.jobs) {
      if (job.finishedAt !== null && now - job.finishedAt > this.ttlMs) {
        this.jobs.delete(id);
        dropped = true;
      }
    }
    if (this.jobs.size > this.maxJobs) {
      const finished = [...this.jobs.values()]
        .filter((job) => job.finishedAt !== null)
        .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
      for (const job of finished) {
        if (this.jobs.size <= this.maxJobs) break;
        this.jobs.delete(job.id);
        dropped = true;
      }
    }
    if (dropped) this.touch();
  }
}

// Runs job bodies with a cap on how many execute at once and how many
// may wait their turn. Submitting past the waiting cap throws, so the
// API can answer 429 instead of accepting work it cannot finish.
export class JobRunner {
  private running = 0;
  private readonly queue: Array<{ job: Job; body: (job: Job) => Promise<void> }> = [];
  // Called once per job when it reaches a final state (done, failed
  // or cancelled), however it got there. The app uses it to fire the
  // job's webhook. Pausing is not final and does not call it.
  onFinish: ((job: Job) => void) | null = null;
  // Called on every status change the runner makes, so the app can
  // persist the job store.
  onChange: ((job: Job) => void) | null = null;

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueued: number,
  ) {}

  get activeCount(): number {
    return this.running + this.queue.length;
  }

  submit(job: Job, body: (job: Job) => Promise<void>): boolean {
    if (this.running >= this.maxConcurrent && this.queue.length >= this.maxQueued) {
      return false;
    }
    this.queue.push({ job, body });
    this.pump();
    return true;
  }

  private pump(): void {
    while (this.running < this.maxConcurrent && this.queue.length > 0) {
      const item = this.queue.shift();
      if (!item) return;
      const { job, body } = item;
      if (job.cancelRequested) {
        // Cancelled while it waited: the body never runs.
        job.status = 'cancelled';
        job.finishedAt = Date.now();
        this.onChange?.(job);
        this.onFinish?.(job);
        continue;
      }
      if (job.pauseRequested) {
        // Paused before it started: the body runs on resume instead.
        job.status = 'paused';
        this.onChange?.(job);
        continue;
      }
      this.running += 1;
      job.status = 'running';
      job.startedAt = job.startedAt ?? Date.now();
      this.onChange?.(job);
      body(job)
        .catch((error: unknown) => {
          job.note =
            error instanceof Error
              ? `The job stopped early: ${error.message}`
              : 'The job stopped early.';
          job.status = 'failed';
        })
        .finally(() => {
          if (job.cancelRequested && job.status !== 'failed') {
            job.status = 'cancelled';
            job.finishedAt = Date.now();
          } else if (job.pauseRequested && job.status === 'running') {
            // The body stopped between pages with its frontier saved.
            // Not finished: no finish time, no webhook.
            job.status = 'paused';
            job.note =
              job.note ?? 'The job is paused. Resume it to carry on from where it stopped.';
          } else if (job.status === 'running') {
            job.status = 'done';
            job.finishedAt = Date.now();
          } else if (job.finishedAt === null) {
            job.finishedAt = Date.now();
          }
          const final =
            job.status === 'done' || job.status === 'failed' || job.status === 'cancelled';
          this.onChange?.(job);
          if (final) this.onFinish?.(job);
          this.running -= 1;
          this.pump();
        });
    }
  }
}
