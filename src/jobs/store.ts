import { randomUUID } from 'node:crypto';
import type { WebhookConfig, WebhookDelivery } from '../webhooks/deliver.js';

// Jobs are the crawl and batch machinery. A job is created by a POST,
// runs in the background, and is read back through its status and results
// endpoints. Jobs live in memory only: restarting the server loses every
// job and its results, which the README states plainly. Two bounds keep
// memory in check: a job is dropped once it has been finished for longer
// than the configured time to live, and the store keeps at most the
// configured number of jobs, dropping the oldest finished ones first. A
// running job is never dropped.

export type JobKind = 'crawl' | 'batch';
export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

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
  // The webhook registered with the job, if any, and the record of
  // what was delivered to it when the job finished.
  webhook?: WebhookConfig;
  deliveries: WebhookDelivery[];
  // The API key that created the job, when one did. Jobs created
  // without a key (open mode, or by the operator's session) carry
  // null. Recorded for the cost receipt's ownership; nothing reads
  // it back as an authorization check in this single-operator build.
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
  };
  note?: string;
  budgetReached?: string;
  tokensSpent?: number;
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
    },
    ...(job.note ? { note: job.note } : {}),
    ...(job.budgetReached ? { budgetReached: job.budgetReached } : {}),
    ...(job.tokensSpent !== undefined ? { tokensSpent: job.tokensSpent } : {}),
  };
}

export class JobStore {
  private readonly jobs = new Map<string, Job>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxJobs: number,
  ) {}

  create(
    kind: JobKind,
    seedUrl?: string,
    extras: { webhook?: WebhookConfig; ownerKeyId?: string | null } = {},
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
      deliveries: [],
      ownerKeyId: extras.ownerKeyId ?? null,
      ...(extras.webhook ? { webhook: extras.webhook } : {}),
    };
    this.jobs.set(job.id, job);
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

  // Asks a queued or running job to stop. Returns false when the job is
  // unknown or already finished.
  requestCancel(id: string, kind?: JobKind): boolean {
    const job = this.get(id, kind);
    if (!job) return false;
    if (job.status === 'queued' || job.status === 'running') {
      job.cancelRequested = true;
      return true;
    }
    return false;
  }

  get size(): number {
    return this.jobs.size;
  }

  // Drops expired finished jobs, then the oldest finished jobs while the
  // store is over its cap. Running and queued jobs are never dropped.
  sweep(now: number = Date.now()): void {
    for (const [id, job] of this.jobs) {
      if (job.finishedAt !== null && now - job.finishedAt > this.ttlMs) {
        this.jobs.delete(id);
      }
    }
    if (this.jobs.size <= this.maxJobs) return;
    const finished = [...this.jobs.values()]
      .filter((job) => job.finishedAt !== null)
      .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    for (const job of finished) {
      if (this.jobs.size <= this.maxJobs) break;
      this.jobs.delete(job.id);
    }
  }
}

// Runs job bodies with a cap on how many execute at once and how many
// may wait their turn. Submitting past the waiting cap throws, so the
// API can answer 429 instead of accepting work it cannot finish.
export class JobRunner {
  private running = 0;
  private readonly queue: Array<{ job: Job; body: (job: Job) => Promise<void> }> = [];
  // Called once per job when it reaches its final state, however it
  // got there. The app uses it to fire the job's webhook.
  onFinish: ((job: Job) => void) | null = null;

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
        this.onFinish?.(job);
        continue;
      }
      this.running += 1;
      job.status = 'running';
      job.startedAt = Date.now();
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
          } else if (job.status === 'running') {
            job.status = 'done';
          }
          job.finishedAt = Date.now();
          this.onFinish?.(job);
          this.running -= 1;
          this.pump();
        });
    }
  }
}
