import * as cheerio from 'cheerio';
import type { AppConfig } from '../config.js';
import { ScrapeError } from '../guard/errors.js';
import { fetchGuarded } from '../net/httpClient.js';
import type { ScrapeResult, ScrapeService } from '../scrape/service.js';

// Web search. PageGlean has no search index of its own and no API key is
// configured for one, so search reads the public Bing results page, the
// same page a browser shows, through the guarded fetcher with
// PageGlean's own user agent. The result links there are redirect
// wrappers; the destination is carried in the wrapper's u parameter as
// base64 after an "a1" marker, and is decoded here. Each hit is then
// scraped through the ordinary pipeline, so callers get full page
// markdown, not snippets.
//
// This design depends on a page PageGlean does not control. If Bing
// cannot be reached, or answers without usable results, the search
// fails with a clear error. It never invents results.

export interface SearchHit {
  url: string;
  title: string;
}

export interface SearchOutcome {
  query: string;
  source: string;
  results: ScrapeResult[];
  failures: Array<{ url: string; code: string; error: string }>;
}

type FetchFn = typeof fetchGuarded;

export function unwrapBingUrl(href: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(href, 'https://www.bing.com');
  } catch {
    return null;
  }
  if (parsed.pathname.startsWith('/ck/')) {
    const u = parsed.searchParams.get('u');
    if (u && u.startsWith('a1')) {
      try {
        const decoded = Buffer.from(
          u.slice(2).replace(/-/g, '+').replace(/_/g, '/'),
          'base64',
        ).toString('utf8');
        const target = new URL(decoded);
        if (target.protocol === 'http:' || target.protocol === 'https:') {
          return target.toString();
        }
      } catch {
        return null;
      }
    }
    return null;
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return parsed.toString();
  }
  return null;
}

export function parseBingResults(html: string): SearchHit[] {
  const $ = cheerio.load(html);
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  $('.b_algo h2 a').each((_, element) => {
    const href = $(element).attr('href');
    if (!href) return;
    const url = unwrapBingUrl(href);
    if (!url || seen.has(url)) return;
    seen.add(url);
    hits.push({ url, title: $(element).text().trim() });
  });
  return hits;
}

export class SearchService {
  constructor(
    private readonly config: AppConfig,
    private readonly service: ScrapeService,
    private readonly fetchFn: FetchFn = fetchGuarded,
  ) {}

  async search(query: string, limit: number, ownerKeyId: string | null = null): Promise<SearchOutcome> {
    const searchUrl = `${this.config.searchBaseUrl}?q=${encodeURIComponent(query)}`;
    let page;
    try {
      page = await this.fetchFn(searchUrl, this.config);
    } catch {
      throw new ScrapeError(
        'SEARCH_UNAVAILABLE',
        'The search source could not be reached, so no search was run. PageGlean search reads the public Bing results page; check the connection and try again.',
        502,
      );
    }
    const hits = parseBingResults(page.body);
    if (hits.length === 0) {
      throw new ScrapeError(
        'SEARCH_UNAVAILABLE',
        'The search source answered without any usable results, so no search was run. PageGlean search reads the public Bing results page, and it did not return results this time.',
        502,
      );
    }

    const results: ScrapeResult[] = [];
    const failures: SearchOutcome['failures'] = [];
    for (const hit of hits) {
      if (results.length >= limit) break;
      try {
        const result = await this.service.scrape(hit.url, { ownerKeyId });
        if (result.status >= 400) {
          failures.push({
            url: hit.url,
            code: 'HTTP_ERROR',
            error: `The page answered HTTP ${result.status}.`,
          });
        } else {
          results.push(result);
        }
      } catch (error) {
        failures.push({
          url: hit.url,
          code: error instanceof ScrapeError ? error.code : 'INTERNAL',
          error:
            error instanceof ScrapeError
              ? error.message
              : 'Something went wrong inside PageGlean while reading this page.',
        });
      }
    }
    return { query, source: 'Bing', results, failures };
  }
}
