import * as cheerio from 'cheerio';
import type { AppConfig } from '../config.js';
import { validateUrl } from '../guard/checkUrl.js';
import { ScrapeError } from '../guard/errors.js';
import { fetchGuarded } from '../net/httpClient.js';
import { RobotsCache } from '../net/robots.js';

// Site mapping: list a site's URLs without scraping their content. Two
// sources are combined: the site's sitemap.xml (following one level of
// sitemap index) and a bounded walk that follows links from the seed
// page. Every fetch goes through the guarded fetcher, discovered URLs
// are filtered through the site's robots.txt, and both sources are
// capped, so a map request stays a small, polite job.

const MAX_CHILD_SITEMAPS = 10;
const MAX_SITEMAP_URLS = 10_000;
const MAX_WALK_PAGES = 100;
const MAX_WALK_DEPTH = 3;

type FetchFn = typeof fetchGuarded;

export function extractLinks(html: string, baseUrl: string): string[] {
  const $ = cheerio.load(html);
  const seen = new Set<string>();
  $('a[href]').each((_, element) => {
    const href = $(element).attr('href');
    if (!href) return;
    try {
      const resolved = new URL(href, baseUrl);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
      resolved.hash = '';
      seen.add(resolved.toString());
    } catch {
      // A malformed href is the page's problem. Skip it.
    }
  });
  return [...seen].slice(0, 500);
}

interface SitemapDoc {
  isIndex: boolean;
  locs: string[];
}

export function parseSitemap(xml: string): SitemapDoc {
  const $ = cheerio.load(xml, { xml: true });
  const locs: string[] = [];
  $('loc').each((_, element) => {
    const text = $(element).text().trim();
    if (text) locs.push(text);
  });
  return { isIndex: $('sitemapindex').length > 0, locs };
}

// Reads the sitemap for an origin and returns the page URLs it lists.
// A missing or unreadable sitemap is not an error: many sites have none,
// and the caller still has the link walk. Every fetch goes through the
// guarded fetcher, so a sitemap pointing at a private address is refused
// like any other fetch.
export async function discoverSitemapUrls(
  origin: string,
  config: AppConfig,
  fetchFn: FetchFn = fetchGuarded,
): Promise<string[]> {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (url: string) => {
    if (!seen.has(url) && found.length < MAX_SITEMAP_URLS) {
      seen.add(url);
      found.push(url);
    }
  };

  let first: SitemapDoc;
  try {
    const page = await fetchFn(`${origin}/sitemap.xml`, config);
    if (page.status >= 400) return [];
    first = parseSitemap(page.body);
  } catch {
    return [];
  }

  if (!first.isIndex) {
    for (const loc of first.locs) add(loc);
    return found;
  }

  for (const child of first.locs.slice(0, MAX_CHILD_SITEMAPS)) {
    try {
      const page = await fetchFn(child, config);
      if (page.status >= 400) continue;
      const doc = parseSitemap(page.body);
      if (doc.isIndex) continue;
      for (const loc of doc.locs) add(loc);
    } catch {
      // One unreadable child sitemap does not sink the others.
    }
  }
  return found;
}

export interface MapOutcome {
  url: string;
  count: number;
  urls: string[];
  fromSitemap: number;
  fromWalk: number;
  truncated: boolean;
}

export class MapService {
  private readonly robots: RobotsCache;

  constructor(
    private readonly config: AppConfig,
    private readonly fetchFn: FetchFn = fetchGuarded,
  ) {
    this.robots = new RobotsCache(config);
  }

  async map(rawUrl: string, limit: number): Promise<MapOutcome> {
    let seed: URL;
    try {
      seed = new URL(rawUrl);
    } catch {
      throw new ScrapeError(
        'INVALID_URL',
        'That does not parse as a URL. Send a full web address, for example https://example.com/.',
      );
    }
    // The seed goes through the same address guard as a scrape, so a map
    // request for a private address is refused the same way.
    await validateUrl(seed.toString(), {
      allowPrivate: this.config.allowPrivateAddresses,
      allowBenchmarkRange: this.config.allowBenchmarkRange,
    });
    const origin = seed.origin;

    const sitemapUrls = (await discoverSitemapUrls(origin, this.config, this.fetchFn)).filter(
      (url) => {
        try {
          return new URL(url).origin === origin;
        } catch {
          return false;
        }
      },
    );

    // The walk: fetch pages starting at the seed and collect their
    // links. Pages are fetched to read their links only; no content is
    // extracted or returned.
    const walked = new Set<string>();
    const visitedPages = new Set<string>();
    const queue: Array<{ url: string; depth: number }> = [{ url: seed.toString(), depth: 0 }];
    visitedPages.add(seed.toString());
    let fetchedPages = 0;
    let walkTruncated = false;
    while (queue.length > 0) {
      const item = queue.shift();
      if (!item) break;
      if (fetchedPages >= MAX_WALK_PAGES) {
        walkTruncated = true;
        break;
      }
      // Once the walk has found at least as many candidate URLs as the
      // caller asked for, fetching more pages would be work done only
      // to throw the results away.
      if (walked.size >= limit) {
        walkTruncated = queue.length > 0;
        break;
      }
      let allowed = false;
      try {
        allowed = await this.robots.isAllowed(new URL(item.url));
      } catch {
        allowed = false;
      }
      if (!allowed) continue;
      fetchedPages += 1;
      let page;
      try {
        page = await this.fetchFn(item.url, this.config);
      } catch {
        continue;
      }
      if (page.status >= 400) continue;
      walked.add(page.finalUrl);
      if (item.depth >= MAX_WALK_DEPTH) continue;
      for (const link of extractLinks(page.body, page.finalUrl)) {
        walked.add(link);
        if (!visitedPages.has(link)) {
          visitedPages.add(link);
          try {
            if (new URL(link).origin === origin) {
              queue.push({ url: link, depth: item.depth + 1 });
            }
          } catch {
            // extractLinks only returns parsed URLs; this is a belt over
            // braces, not an expected path.
          }
        }
      }
    }

    // Merge the two sources, sitemap first, keeping discovery order, and
    // keep only URLs the site's robots.txt allows this agent to fetch.
    const merged: string[] = [];
    const inMerged = new Set<string>();
    let fromSitemap = 0;
    let fromWalk = 0;
    const consider = async (url: string, source: 'sitemap' | 'walk') => {
      if (inMerged.has(url) || merged.length >= limit) return;
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return;
      }
      if (parsed.origin !== origin) return;
      if (!(await this.robots.isAllowed(parsed))) return;
      inMerged.add(url);
      merged.push(url);
      if (source === 'sitemap') fromSitemap += 1;
      else fromWalk += 1;
    };
    for (const url of sitemapUrls) await consider(url, 'sitemap');
    for (const url of walked) await consider(url, 'walk');

    const truncated =
      walkTruncated || sitemapUrls.length + walked.size > merged.length;
    return {
      url: rawUrl,
      count: merged.length,
      urls: merged,
      fromSitemap,
      fromWalk,
      truncated,
    };
  }
}
