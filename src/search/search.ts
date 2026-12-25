import * as cheerio from 'cheerio';
import type { AppConfig } from '../config.js';
import { ScrapeError } from '../guard/errors.js';
import { fetchGuarded } from '../net/httpClient.js';
import type { ScrapeResult, ScrapeService } from '../scrape/service.js';
import {
  configuredProviders,
  faviconFor,
  operatorKeyFor,
  providerLabel,
  queryWithSiteOperators,
  searchWithProvider,
  type ProviderQuery,
  type SearchHit,
  type SearchMode,
  type SearchProviderName,
} from './providers.js';

// Web search. PageGlean has no search index of its own. With no
// provider key configured, search reads the public Bing results page,
// the same page a browser shows, through the guarded fetcher with
// PageGlean's own user agent. With an operator key (or a caller key
// for one request) for Brave, Tavily or Exa, search runs on that
// provider instead; see providers.ts. The caller picks the provider,
// or 'auto' takes the first operator-configured provider and falls
// back to Bing.
//
// Hits carry a snippet and a favicon address. By default each hit is
// then scraped through the ordinary pipeline, so callers get full
// page markdown, not snippets; snippetOnly skips the scraping and
// returns the hits alone. News and images are search modes of their
// own. Query operators the caller wrote (site:, intitle:, filetype:,
// quoted phrases, minus terms) pass through to the provider
// untouched; the site, date and language filters are mapped onto
// each provider's own parameters where it has them.
//
// This design depends on services PageGlean does not control. If a
// source cannot be reached, or answers without usable results, the
// search fails with a clear error. It never invents results.

export type { SearchHit, SearchMode, SearchProviderName } from './providers.js';

export interface SearchOptions {
  provider?: SearchProviderName | 'auto';
  // A caller-supplied key for the named provider, for this request
  // only. Sent only to that provider's endpoint.
  apiKey?: string;
  mode?: SearchMode;
  site?: string;
  excludeSites?: string[];
  language?: string;
  country?: string;
  dateFrom?: string;
  dateTo?: string;
  freshness?: 'day' | 'week' | 'month' | 'year';
  snippetOnly?: boolean;
  includeFavicons?: boolean;
}

export interface SearchOutcome {
  query: string;
  // The provider that answered, by display name ('Bing', 'Brave',
  // 'Tavily', 'Exa'). Kept from the first version of this endpoint.
  source: string;
  provider: SearchProviderName;
  mode: SearchMode;
  snippetOnly: boolean;
  hits: SearchHit[];
  results: ScrapeResult[];
  failures: Array<{ url: string; code: string; error: string }>;
}

type FetchFn = typeof fetchGuarded;
type ProviderFetchFn = Parameters<typeof searchWithProvider>[4];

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
  $('.b_algo').each((_, element) => {
    const $element = $(element);
    const link = $element.find('h2 a').first();
    const href = link.attr('href');
    if (!href) return;
    const url = unwrapBingUrl(href);
    if (!url || seen.has(url)) return;
    seen.add(url);
    const snippet =
      $element.find('.b_caption p, .b_snippet, p').first().text().replace(/\s+/g, ' ').trim() ||
      undefined;
    hits.push({
      url,
      title: link.text().trim(),
      ...(snippet ? { snippet } : {}),
      favicon: faviconFor(url),
    });
  });
  return hits;
}

export function parseBingNewsResults(html: string): SearchHit[] {
  const $ = cheerio.load(html);
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  $('.news-card, .newsitem, article').each((_, element) => {
    const $element = $(element);
    const link = $element.find('a.title, h2 a, a').first();
    const href = link.attr('href') ?? $element.attr('data-url') ?? $element.attr('url');
    if (!href) return;
    const url = unwrapBingUrl(href);
    if (!url || seen.has(url) || url.includes('bing.com')) return;
    seen.add(url);
    const snippet = $element.find('.snippet, .caption, p').first().text().replace(/\s+/g, ' ').trim();
    const source = $element.find('.source, [data-author]').first().text().trim();
    const age = $element.find('.time, [aria-label*="ago"]').first().text().trim();
    hits.push({
      url,
      title: link.text().replace(/\s+/g, ' ').trim(),
      ...(snippet ? { snippet } : {}),
      favicon: faviconFor(url),
      ...(source ? { source } : {}),
      ...(age ? { publishedAt: age } : {}),
    });
  });
  return hits;
}

export function parseBingImageResults(html: string): SearchHit[] {
  const $ = cheerio.load(html);
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  $('a.iusc').each((_, element) => {
    const raw = $(element).attr('m');
    if (!raw) return;
    try {
      const meta = JSON.parse(raw) as { murl?: string; purl?: string; t?: string; desc?: string };
      const imageUrl = meta.murl;
      const pageUrl = meta.purl ?? imageUrl;
      if (!imageUrl || !pageUrl || seen.has(imageUrl)) return;
      seen.add(imageUrl);
      const thumbnail = $(element).find('img').attr('src');
      hits.push({
        url: pageUrl,
        title: meta.t ?? '',
        ...(meta.desc ? { snippet: meta.desc } : {}),
        imageUrl,
        ...(thumbnail ? { thumbnailUrl: thumbnail } : {}),
        favicon: faviconFor(pageUrl),
      });
    } catch {
      // A malformed metadata blob is one skipped image, not a failure.
    }
  });
  return hits;
}

export class SearchService {
  constructor(
    private readonly config: AppConfig,
    private readonly service: ScrapeService,
    private readonly fetchFn: FetchFn = fetchGuarded,
    private readonly providerFetchFn?: ProviderFetchFn,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  // Which provider a request runs on. A named provider with no key
  // (caller or operator) is a plain configuration error, never a
  // silent fall back to a different source than the caller asked for.
  private resolveProvider(options: SearchOptions): {
    provider: SearchProviderName;
    apiKey: string | null;
  } {
    const wanted = options.provider ?? 'auto';
    if (wanted === 'bing') return { provider: 'bing', apiKey: null };
    if (wanted === 'auto') {
      if (options.apiKey) {
        throw new ScrapeError(
          'INVALID_REQUEST',
          'A caller API key needs the provider it belongs to: send provider as brave, tavily or exa with the key.',
        );
      }
      const configured = configuredProviders(this.env);
      const first = configured[0];
      if (!first || first === 'bing') return { provider: 'bing', apiKey: null };
      return { provider: first, apiKey: operatorKeyFor(first, this.env) };
    }
    const apiKey = options.apiKey?.trim() || operatorKeyFor(wanted, this.env);
    if (!apiKey) {
      throw new ScrapeError(
        'SEARCH_PROVIDER_NOT_CONFIGURED',
        `The ${providerLabel(wanted)} search provider has no API key on this server. The operator can set PAGEGLEAN_${wanted.toUpperCase()}_API_KEY, or the caller can send their own key in the apiKey field. Without a key, search runs on the public Bing results page (provider "bing" or "auto").`,
        501,
      );
    }
    return { provider: wanted, apiKey };
  }

  private async bingHits(query: ProviderQuery): Promise<SearchHit[]> {
    // The configured base is the web search address; news and images
    // live beside it on the same host. A custom base that is not a
    // /search path (a test fixture, say) is used as-is for every mode.
    let base = this.config.searchBaseUrl;
    try {
      const parsed = new URL(base);
      if (parsed.pathname.endsWith('/search') && query.mode !== 'web') {
        parsed.pathname =
          query.mode === 'news'
            ? parsed.pathname.replace(/\/search$/, '/news/search')
            : parsed.pathname.replace(/\/search$/, '/images/search');
        base = parsed.toString();
      }
    } catch {
      // loadConfig validated the address; this is only belt and braces.
    }
    const params = new URLSearchParams({ q: queryWithSiteOperators(query) });
    if (query.language) params.set('setlang', query.language);
    if (query.country) params.set('cc', query.country.toUpperCase());
    if (query.freshness || query.dateFrom) {
      // Bing's date filter codes: ez1 past day, ez2 past week, ez3
      // past month. A custom range has no public-page equivalent, so
      // the closest freshness code stands in and the hits are still
      // the source's own.
      const code =
        query.freshness === 'day'
          ? 'ez1'
          : query.freshness === 'week'
            ? 'ez2'
            : query.freshness === 'month' || query.freshness === 'year' || query.dateFrom
              ? 'ez3'
              : null;
      if (code) params.set('filters', `ex1:"${code}"`);
    }
    const separator = base.includes('?') ? '&' : '?';
    let page;
    try {
      page = await this.fetchFn(`${base}${separator}${params.toString()}`, this.config);
    } catch {
      throw new ScrapeError(
        'SEARCH_UNAVAILABLE',
        'The search source could not be reached, so no search was run. PageGlean search reads the public Bing results page; check the connection and try again.',
        502,
      );
    }
    const hits =
      query.mode === 'news'
        ? parseBingNewsResults(page.body)
        : query.mode === 'images'
          ? parseBingImageResults(page.body)
          : parseBingResults(page.body);
    if (hits.length === 0) {
      throw new ScrapeError(
        'SEARCH_UNAVAILABLE',
        'The search source answered without any usable results, so no search was run. PageGlean search reads the public Bing results page, and it did not return results this time.',
        502,
      );
    }
    return hits;
  }

  async search(
    query: string,
    limit: number,
    ownerKeyId: string | null = null,
    options: SearchOptions = {},
  ): Promise<SearchOutcome> {
    if (
      options.provider !== undefined &&
      !['auto', 'bing', 'brave', 'tavily', 'exa'].includes(options.provider)
    ) {
      throw new ScrapeError(
        'INVALID_REQUEST',
        `The provider "${String(options.provider)}" is not a search provider. Use auto, bing, brave, tavily or exa.`,
      );
    }
    if (options.mode !== undefined && !['web', 'news', 'images'].includes(options.mode)) {
      throw new ScrapeError(
        'INVALID_REQUEST',
        `The mode "${String(options.mode)}" is not a search mode. Use web, news or images.`,
      );
    }
    if (
      options.freshness !== undefined &&
      !['day', 'week', 'month', 'year'].includes(options.freshness)
    ) {
      throw new ScrapeError(
        'INVALID_REQUEST',
        `The freshness "${String(options.freshness)}" is not a freshness window. Use day, week, month or year.`,
      );
    }
    const mode: SearchMode = options.mode ?? 'web';
    const snippetOnly = options.snippetOnly === true;
    const providerQuery: ProviderQuery = {
      query,
      limit,
      mode,
      site: options.site,
      excludeSites: options.excludeSites,
      language: options.language,
      country: options.country,
      dateFrom: options.dateFrom,
      dateTo: options.dateTo,
      freshness: options.freshness,
    };
    const { provider, apiKey } = this.resolveProvider(options);
    let hits =
      provider === 'bing'
        ? await this.bingHits(providerQuery)
        : await searchWithProvider(
            provider,
            providerQuery,
            apiKey as string,
            this.env,
            this.providerFetchFn,
          );
    if (hits.length === 0) {
      throw new ScrapeError(
        'SEARCH_UNAVAILABLE',
        `The ${providerLabel(provider)} search provider answered without any usable results, so no search was run.`,
        502,
      );
    }
    hits = hits.slice(0, limit);
    if (options.includeFavicons === false) {
      hits = hits.map(({ favicon: _favicon, ...hit }) => hit);
    }

    const results: ScrapeResult[] = [];
    const failures: SearchOutcome['failures'] = [];
    if (!snippetOnly) {
      for (const hit of hits) {
        if (results.length >= limit) break;
        // An image hit whose url is the image itself has no page to
        // scrape; the hit is the result.
        if (mode === 'images' && hit.imageUrl && hit.url === hit.imageUrl) continue;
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
    }
    return {
      query,
      source: providerLabel(provider),
      provider,
      mode,
      snippetOnly,
      hits,
      results,
      failures,
    };
  }
}
