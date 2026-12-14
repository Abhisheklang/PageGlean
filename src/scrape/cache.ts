import { createHash } from 'node:crypto';
import type { ScrapeInternal } from './service.js';

// An in-memory scrape cache behind the cache controls. Entries are
// keyed by the URL plus a hash of every option that changes the
// result, including the owner key, so one caller never receives
// another caller's page. Secret-bearing options (cookies, custom
// headers, scripts, actions) keep a scrape out of the cache entirely:
// personalized content is fetched fresh every time, and the hash
// below never sees a credential value because those scrapes are not
// stored. Freshness revalidation uses the stored ETag and
// Last-Modified validators.

export interface CacheEntry {
  internal: ScrapeInternal;
  etag?: string;
  lastModified?: string;
  storedAt: number;
}

const MAX_ENTRIES = 200;

export class ScrapeCache {
  private readonly entries = new Map<string, CacheEntry>();

  static keyFor(url: string, optionShape: unknown): string {
    const hash = createHash('sha256')
      .update(JSON.stringify(optionShape))
      .digest('hex');
    return `${url}\n${hash}`;
  }

  get(key: string): CacheEntry | undefined {
    const entry = this.entries.get(key);
    if (entry) {
      // Refresh recency so the eviction below drops cold entries.
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    return entry;
  }

  set(key: string, entry: CacheEntry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}
