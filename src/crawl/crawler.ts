import type { AppConfig } from '../config.js';
import type { Job } from '../jobs/store.js';
import { scrapeIntoJob } from '../jobs/work.js';
import { discoverSitemapUrls } from '../map/siteMap.js';
import type { ScrapeService } from '../scrape/service.js';

// Breadth-first crawl. The queue starts with the seed and the site's
// sitemap URLs; every page is scraped through the ordinary scrape
// pipeline, so the address guard, robots rules and per-host spacing all
// apply to crawled pages exactly as they do to a single scrape. Links
// are followed on the seed's origin unless the caller allows external
// links. Pages are scraped one at a time: a crawl is a guest on the
// site it reads, and the per-host limiter already spaces the requests.

export interface CrawlOptions {
  maxPages: number;
  maxDepth: number;
  includePatterns: string[];
  excludePatterns: string[];
  allowExternalLinks: boolean;
}

// The most URLs one crawl tracks, however large the sitemap is. Past
// this the crawl works with what it has and says so in its note.
const MAX_DISCOVERED = 1000;

// A pattern is matched against the whole URL. An asterisk matches any
// run of characters; every other character matches itself.
export function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(escaped);
}

function normalize(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

export async function runCrawl(
  job: Job,
  service: ScrapeService,
  config: AppConfig,
  seedRaw: string,
  options: CrawlOptions,
): Promise<void> {
  const seed = new URL(seedRaw);
  const origin = seed.origin;
  const includes = options.includePatterns.map(patternToRegExp);
  const excludes = options.excludePatterns.map(patternToRegExp);
  const matches = (url: string): boolean => {
    if (includes.length > 0 && !includes.some((re) => re.test(url))) return false;
    if (excludes.some((re) => re.test(url))) return false;
    return true;
  };

  const visited = new Set<string>();
  const queue: Array<{ url: string; depth: number }> = [];
  let discoveryCapped = false;
  const enqueue = (raw: string, depth: number, isSeed = false): void => {
    const url = normalize(raw);
    if (!url || visited.has(url)) return;
    // The patterns govern what the crawl discovers. The seed is the
    // caller's own starting point and is always crawled.
    if (!isSeed && !matches(url)) return;
    if (visited.size >= MAX_DISCOVERED) {
      discoveryCapped = true;
      return;
    }
    visited.add(url);
    queue.push({ url, depth });
    job.totalDiscovered = visited.size;
  };

  enqueue(seed.toString(), 0, true);

  // Sitemap URLs join the queue at depth 1, on the seed's origin only:
  // the sitemap is the site's own list of what it wants read.
  const sitemapUrls = await discoverSitemapUrls(origin, config);
  for (const candidate of sitemapUrls) {
    const parsed = normalize(candidate);
    if (!parsed) continue;
    try {
      if (new URL(parsed).origin !== origin) continue;
    } catch {
      continue;
    }
    enqueue(parsed, 1);
  }
  if (discoveryCapped) {
    job.note = `The crawl found more URLs than the ${MAX_DISCOVERED} it tracks, so only the first ${MAX_DISCOVERED} were queued.`;
  }

  while (queue.length > 0) {
    if (job.cancelRequested) {
      job.note = 'The crawl was cancelled.';
      break;
    }
    if (job.pages.length + job.failures.length >= options.maxPages) {
      job.note = `The crawl stopped at the page limit of ${options.maxPages}. Raise maxPages to crawl more of the site.`;
      break;
    }
    const item = queue.shift();
    if (!item) break;
    // Sitemap entries join at depth 1 whatever the caller's depth limit
    // is; the limit still governs what is actually scraped.
    if (item.depth > options.maxDepth) continue;
    const result = await scrapeIntoJob(job, service, item.url);
    if (!result) continue;
    if (item.depth >= options.maxDepth) continue;
    for (const link of result.links) {
      if (!options.allowExternalLinks) {
        try {
          if (new URL(link).origin !== origin) continue;
        } catch {
          continue;
        }
      }
      enqueue(link, item.depth + 1);
    }
  }
}
