// Inbound limits for the scrape endpoint. The outbound side already
// spaces requests per target host; these two limit what callers can do to
// this service: a per-source-address request rate, and a cap on how many
// scrapes run at once, with a bounded queue past the cap so a burst
// waits instead of failing. Both answer 429 with a Retry-After value
// when they trip. Callers are keyed by the address on the socket, never by a
// forwarding header, which any caller can write anything into.

export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  check(key: string, now: number = Date.now()): { allowed: boolean; retryAfterSeconds: number } {
    const entry = this.hits.get(key);
    if (!entry || now >= entry.resetAt) {
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      this.sweep(now);
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (entry.count >= this.max) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    }
    entry.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  private sweep(now: number): void {
    if (this.hits.size < 10_000) return;
    for (const [key, entry] of this.hits) {
      if (now >= entry.resetAt) this.hits.delete(key);
    }
  }
}

// How long a queued request waits for a slot before it is answered
// 429 instead. Long enough to ride out a burst of ordinary scrapes,
// short enough that a caller is not held open behind a stuck queue.
const QUEUE_WAIT_MS = 30_000;

interface QueuedWaiter {
  resolve: (acquired: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
  onAbort: () => void;
  signal?: AbortSignal;
}

export class ConcurrencyGate {
  private inFlight = 0;
  private readonly queue: QueuedWaiter[] = [];

  // maxQueued is the bounded waiting room past the running cap.
  // Requests inside it wait for a slot; a request that arrives when
  // the room is full, or waits past QUEUE_WAIT_MS, is refused so the
  // route can answer an honest 429. A maxQueued of 0 keeps the old
  // behaviour: past the cap, refuse at once.
  constructor(
    private readonly max: number,
    private readonly maxQueued: number = 0,
  ) {}

  tryAcquire(): boolean {
    if (this.inFlight >= this.max || this.queue.length > 0) return false;
    this.inFlight += 1;
    return true;
  }

  // Takes a slot now if one is free, otherwise joins the bounded
  // queue. Resolves false when the queue is full, the wait runs
  // out, or the caller goes away while waiting (the signal), so a
  // disconnected caller never takes a slot nobody is waiting for.
  acquire(signal?: AbortSignal): Promise<boolean> {
    if (this.tryAcquire()) return Promise.resolve(true);
    if (this.queue.length >= this.maxQueued || signal?.aborted) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      const waiter: QueuedWaiter = {
        resolve,
        settled: false,
        signal,
        timer: setTimeout(() => this.settle(waiter, false), QUEUE_WAIT_MS),
        onAbort: () => this.settle(waiter, false),
      };
      waiter.timer.unref?.();
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private settle(waiter: QueuedWaiter, acquired: boolean): void {
    if (waiter.settled) return;
    waiter.settled = true;
    clearTimeout(waiter.timer);
    waiter.signal?.removeEventListener('abort', waiter.onAbort);
    const index = this.queue.indexOf(waiter);
    if (index >= 0) this.queue.splice(index, 1);
    waiter.resolve(acquired);
  }

  release(): void {
    // Hand the slot straight to the longest-waiting caller: the
    // in-flight count does not drop, so no new arrival can jump the
    // queue in between.
    while (this.queue.length > 0) {
      const next = this.queue[0] as QueuedWaiter;
      if (next.settled) {
        this.queue.shift();
        continue;
      }
      this.settle(next, true);
      return;
    }
    this.inFlight = Math.max(0, this.inFlight - 1);
  }

  get active(): number {
    return this.inFlight;
  }

  get queued(): number {
    return this.queue.length;
  }
}
