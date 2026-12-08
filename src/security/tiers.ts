// Tiered inbound limits, on top of the flat per-source rate limit.
// Three kinds of traffic cost more than an ordinary scrape and get a
// stricter budget of their own, counted in a one minute window per
// source address:
//
// - blocked: requests that tried to fetch a blocked address. A caller
//   probing for internal services burns this budget quickly, and once
//   it is gone every data endpoint answers 429 for a while, not just
//   the scrape endpoint.
// - browser: scrapes and extractions the browser renderer had to read.
//   Rendering is the most expensive thing the server does.
// - authFail: failed API key presentations, counted per source and
//   per presented key identifier, so guessing keys is throttled
//   separately from ordinary traffic.
//
// The windows are sliding: each hit is stamped, and a hit stops
// counting once it is a minute old.

export const TIER_WINDOW_MS = 60_000;

export class TierWindow {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly max: number) {}

  private recent(key: string, now: number): number[] {
    const kept = (this.hits.get(key) ?? []).filter((at) => now - at < TIER_WINDOW_MS);
    if (kept.length === 0) this.hits.delete(key);
    else this.hits.set(key, kept);
    return kept;
  }

  record(key: string, now: number = Date.now()): void {
    const kept = this.recent(key, now);
    kept.push(now);
    this.hits.set(key, kept);
    if (this.hits.size > 10_000) {
      for (const other of [...this.hits.keys()]) this.recent(other, now);
    }
  }

  count(key: string, now: number = Date.now()): number {
    return this.recent(key, now).length;
  }

  exceeded(key: string, now: number = Date.now()): boolean {
    return this.count(key, now) >= this.max;
  }

  retryAfterSeconds(key: string, now: number = Date.now()): number {
    const kept = this.recent(key, now);
    if (kept.length === 0) return 1;
    const oldest = Math.min(...kept);
    return Math.max(1, Math.ceil((oldest + TIER_WINDOW_MS - now) / 1000));
  }
}

export interface TierLimits {
  blocked: TierWindow;
  browser: TierWindow;
  authFail: TierWindow;
}

export function createTierLimits(config: {
  blockedLimitMax: number;
  browserLimitMax: number;
  authFailLimitMax: number;
}): TierLimits {
  return {
    blocked: new TierWindow(config.blockedLimitMax),
    browser: new TierWindow(config.browserLimitMax),
    authFail: new TierWindow(config.authFailLimitMax),
  };
}

// Failed key presentations are counted against the source and the
// identifier together: one source guessing many identifiers and many
// sources guessing one identifier both stay inside one budget each.
export function authFailKey(source: string, keyId: string | null): string {
  return `${source}|${keyId ?? '-'}`;
}
