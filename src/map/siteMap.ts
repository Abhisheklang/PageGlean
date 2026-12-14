import * as cheerio from 'cheerio';
import type { AppConfig } from '../config.js';
import { validateUrl } from '../guard/checkUrl.js';
import { ScrapeError } from '../guard/errors.js';
import { fetchGuarded } from '../net/httpClient.js';
import { RobotsCache } from '../net/robots.js';

// Site mapping: list a site's URLs without scraping their content.
// Sources are combined, each capped and each fetch guarded:
//   sitemap  the conventional /sitemap.xml (with two alternate names
//            tried when it yields nothing), following one level of
//            sitemap index;
//   robots   the sitemap addresses robots.txt declares;
//   walk     a bounded link walk from the seed page;
//   commonPaths  a short list of paths most sites have (/about,
//            /pricing, ...), probed and kept only when they answer
//            with a real page rather than the site's soft-404 page;
//   feeds    RSS/Atom feeds the walked pages declare, plus the
//            conventional feed paths, with their item links;
//   certificateTransparency  hostnames under the seed's domain from
//            the public certificate logs (crt.sh), opt-in because it
//            asks a third party about the domain.
// The first three run by default; the probing and third-party
// sources are opt-in. Discovered URLs are filtered through the
// site's robots.txt before they are listed.

const MAX_CHILD_SITEMAPS = 10;
const MAX_SITEMAP_URLS = 10_000;
const DEFAULT_WALK_PAGES = 100;
const DEFAULT_WALK_DEPTH = 3;
const MAX_CT_HOSTNAMES = 200;

const SITEMAP_PATHS = ['/sitemap.xml', '/sitemap_index.xml', '/sitemap-index.xml'];
const FEED_PATHS = ['/feed.xml', '/rss.xml', '/atom.xml', '/feed/'];
export const COMMON_PATHS = [
  '/about',
  '/about-us',
  '/contact',
  '/blog',
  '/news',
  '/products',
  '/services',
  '/pricing',
  '/docs',
  '/help',
  '/faq',
  '/support',
  '/team',
  '/careers',
  '/privacy',
  '/terms',
  '/login',
  '/signup',
  '/search',
];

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

// Feed addresses a page declares in its head, resolved against the
// page address.
export function extractFeedLinks(html: string, baseUrl: string): string[] {
  const $ = cheerio.load(html);
  const seen = new Set<string>();
  $('link[rel~="alternate"][href]').each((_, element) => {
    const type = ($(element).attr('type') ?? '').toLowerCase();
    if (!type.includes('rss') && !type.includes('atom')) return;
    const href = $(element).attr('href');
    if (!href) return;
    try {
      const resolved = new URL(href, baseUrl);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
      resolved.hash = '';
      seen.add(resolved.toString());
    } catch {
      // Skip a malformed href.
    }
  });
  return [...seen].slice(0, 20);
}

// Item links inside an RSS or Atom document. Returns null when the
// document is not a feed at all, so a probed path that answers with
// an ordinary page is not mistaken for one.
export function parseFeedLinks(xml: string, baseUrl: string): string[] | null {
  if (!/<(rss|feed)[\s>]/i.test(xml.slice(0, 4096))) return null;
  const $ = cheerio.load(xml, { xml: true });
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    if (!raw) return;
    try {
      const resolved = new URL(raw.trim(), baseUrl);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
      resolved.hash = '';
      seen.add(resolved.toString());
    } catch {
      // Skip a malformed item link.
    }
  };
  $('item > link').each((_, element) => add($(element).text()));
  $('entry > link[href]').each((_, element) => add($(element).attr('href')));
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

export interface SitemapDiscovery {
  // URLs from the conventional sitemap paths.
  urls: string[];
  // URLs from sitemaps robots.txt declared.
  declaredUrls: string[];
}

// Reads the sitemaps for an origin and returns the page URLs they
// list. A missing or unreadable sitemap is not an error: many sites
// have none, and the caller still has the other sources. Every fetch
// goes through the guarded fetcher, so a sitemap pointing at a
// private address is refused like any other fetch. The alternate
// conventional names are tried only when /sitemap.xml yields nothing,
// so the common case costs one request.
export async function discoverSitemaps(
  origin: string,
  config: AppConfig,
  fetchFn: FetchFn = fetchGuarded,
  declaredSitemapUrls: string[] = [],
  includeConventional = true,
): Promise<SitemapDiscovery> {
  const readOne = async (sitemapUrl: string, add: (url: string) => void): Promise<number> => {
    let first: SitemapDoc;
    try {
      const page = await fetchFn(sitemapUrl, config);
      if (page.status >= 400) return 0;
      first = parseSitemap(page.body);
    } catch {
      return 0;
    }
    let added = 0;
    const counted = (url: string) => {
      added += 1;
      add(url);
    };
    if (!first.isIndex) {
      for (const loc of first.locs) counted(loc);
      return added;
    }
    for (const child of first.locs.slice(0, MAX_CHILD_SITEMAPS)) {
      try {
        const page = await fetchFn(child, config);
        if (page.status >= 400) continue;
        const doc = parseSitemap(page.body);
        if (doc.isIndex) continue;
        for (const loc of doc.locs) counted(loc);
      } catch {
        // One unreadable child sitemap does not sink the others.
      }
    }
    return added;
  };

  const collect = () => {
    const found: string[] = [];
    const seen = new Set<string>();
    return {
      found,
      add: (url: string) => {
        if (!seen.has(url) && found.length < MAX_SITEMAP_URLS) {
          seen.add(url);
          found.push(url);
        }
      },
    };
  };

  const conventional = collect();
  if (includeConventional) {
    for (const sitemapPath of SITEMAP_PATHS) {
      const added = await readOne(`${origin}${sitemapPath}`, conventional.add);
      if (added > 0) break;
    }
  }

  const declared = collect();
  for (const sitemapUrl of declaredSitemapUrls.slice(0, MAX_CHILD_SITEMAPS)) {
    await readOne(sitemapUrl, declared.add);
  }

  return { urls: conventional.found, declaredUrls: declared.found };
}

// The plain form the crawler seeds from: every sitemap URL found,
// conventional and declared together, deduplicated.
export async function discoverSitemapUrls(
  origin: string,
  config: AppConfig,
  fetchFn: FetchFn = fetchGuarded,
  declaredSitemapUrls: string[] = [],
): Promise<string[]> {
  const { urls, declaredUrls } = await discoverSitemaps(
    origin,
    config,
    fetchFn,
    declaredSitemapUrls,
  );
  return [...new Set([...urls, ...declaredUrls])].slice(0, MAX_SITEMAP_URLS);
}

// True when host is the seed host or a subdomain of it. The seed host
// is the suffix base as given: mapping www.example.com with
// subdomains on lists hosts under www.example.com, not siblings of
// it. That is the predictable reading of the option.
export function isSameOrSubdomain(host: string, seedHost: string): boolean {
  const lowerHost = host.toLowerCase();
  const lowerSeed = seedHost.toLowerCase();
  return lowerHost === lowerSeed || lowerHost.endsWith(`.${lowerSeed}`);
}

// Hostnames under a domain from the certificate transparency logs,
// through crt.sh's public JSON view. Opt-in at the call site: it asks
// a third party about the domain. IP addresses and single-label hosts
// have no subdomains to find and answer empty without a request.
export async function certificateTransparencyHostnames(
  hostname: string,
  config: AppConfig,
  fetchFn: FetchFn = fetchGuarded,
): Promise<string[]> {
  const domain = hostname.toLowerCase();
  if (!domain.includes('.') || /^[\d.]+$/.test(domain) || domain.includes(':')) return [];
  let body: string;
  try {
    const page = await fetchFn(
      `https://crt.sh/?q=${encodeURIComponent(`%.${domain}`)}&output=json`,
      config,
    );
    if (page.status >= 400) return [];
    body = page.body;
  } catch {
    return [];
  }
  let records: unknown;
  try {
    records = JSON.parse(body);
  } catch {
    return [];
  }
  if (!Array.isArray(records)) return [];
  const hosts = new Set<string>();
  for (const record of records) {
    const nameValue =
      typeof record === 'object' && record !== null
        ? (record as { name_value?: unknown }).name_value
        : undefined;
    if (typeof nameValue !== 'string') continue;
    for (const name of nameValue.split('\n')) {
      const host = name.trim().toLowerCase().replace(/^\*\./, '');
      if (host && isSameOrSubdomain(host, domain) && /^[a-z0-9.-]+$/.test(host)) {
        hosts.add(host);
      }
    }
    if (hosts.size >= MAX_CT_HOSTNAMES) break;
  }
  return [...hosts].slice(0, MAX_CT_HOSTNAMES).sort();
}

export interface MapSources {
  sitemap?: boolean;
  robots?: boolean;
  walk?: boolean;
  commonPaths?: boolean;
  feeds?: boolean;
  certificateTransparency?: boolean;
}

export interface MapOptions {
  sources?: MapSources;
  // How deep the link walk follows, and how many pages it fetches.
  maxDepth?: number;
  maxWalkPages?: number;
  // List URLs on subdomains of the seed host as well as the seed
  // origin itself, and let the walk follow links onto them.
  includeSubdomains?: boolean;
}

export interface MapOutcome {
  url: string;
  count: number;
  urls: string[];
  fromSitemap: number;
  fromWalk: number;
  fromRobots: number;
  fromCommonPaths: number;
  fromFeeds: number;
  fromCertificateTransparency: number;
  // Subdomain hostnames found, from certificate transparency and
  // from listed URLs on other hosts.
  subdomains: string[];
  truncated: boolean;
}

type MapSourceName =
  | 'sitemap'
  | 'walk'
  | 'robots'
  | 'commonPaths'
  | 'feeds'
  | 'certificateTransparency';

export class MapService {
  private readonly robots: RobotsCache;

  constructor(
    private readonly config: AppConfig,
    private readonly fetchFn: FetchFn = fetchGuarded,
  ) {
    this.robots = new RobotsCache(config, fetchFn);
  }

  async map(rawUrl: string, limit: number, options: MapOptions = {}): Promise<MapOutcome> {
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
    const sources: Required<MapSources> = {
      sitemap: options.sources?.sitemap ?? true,
      robots: options.sources?.robots ?? true,
      walk: options.sources?.walk ?? true,
      commonPaths: options.sources?.commonPaths ?? false,
      feeds: options.sources?.feeds ?? false,
      certificateTransparency: options.sources?.certificateTransparency ?? false,
    };
    const includeSubdomains = options.includeSubdomains ?? false;
    const hostAllowed = (parsed: URL): boolean =>
      parsed.origin === origin ||
      ((includeSubdomains || sources.certificateTransparency) &&
        isSameOrSubdomain(parsed.hostname, seed.hostname));

    const declaredSitemaps = sources.robots ? await this.robots.sitemapUrls(origin) : [];
    const sitemaps =
      sources.sitemap || sources.robots
        ? await discoverSitemaps(
            origin,
            this.config,
            this.fetchFn,
            sources.robots ? declaredSitemaps : [],
            sources.sitemap,
          )
        : { urls: [], declaredUrls: [] };
    const sitemapUrls = sources.sitemap ? sitemaps.urls.filter((url) => this.parses(url)) : [];
    const robotsUrls = sources.robots
      ? sitemaps.declaredUrls.filter((url) => this.parses(url))
      : [];

    // The walk: fetch pages starting at the seed and collect their
    // links. Pages are fetched to read their links only; no content is
    // extracted or returned. Feed declarations seen along the way are
    // kept for the feeds source.
    const walked = new Set<string>();
    const declaredFeeds = new Set<string>();
    let walkTruncated = false;
    if (sources.walk) {
      const maxWalkPages = options.maxWalkPages ?? DEFAULT_WALK_PAGES;
      const maxWalkDepth = options.maxDepth ?? DEFAULT_WALK_DEPTH;
      const visitedPages = new Set<string>();
      const queue: Array<{ url: string; depth: number }> = [{ url: seed.toString(), depth: 0 }];
      visitedPages.add(seed.toString());
      let fetchedPages = 0;
      while (queue.length > 0) {
        const item = queue.shift();
        if (!item) break;
        if (fetchedPages >= maxWalkPages) {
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
        if (sources.feeds) {
          for (const feed of extractFeedLinks(page.body, page.finalUrl)) declaredFeeds.add(feed);
        }
        if (item.depth >= maxWalkDepth) continue;
        for (const link of extractLinks(page.body, page.finalUrl)) {
          walked.add(link);
          if (!visitedPages.has(link)) {
            visitedPages.add(link);
            try {
              if (hostAllowed(new URL(link))) {
                queue.push({ url: link, depth: item.depth + 1 });
              }
            } catch {
              // extractLinks only returns parsed URLs; this is a belt over
              // braces, not an expected path.
            }
          }
        }
      }
    }

    const commonPathUrls = sources.commonPaths ? await this.probeCommonPaths(origin) : [];
    const feedUrls = sources.feeds ? await this.readFeeds(origin, declaredFeeds) : [];
    const ctHosts = sources.certificateTransparency
      ? await certificateTransparencyHostnames(seed.hostname, this.config, this.fetchFn)
      : [];
    const ctUrls = ctHosts.map((host) => `https://${host}/`);

    // Merge the sources in a fixed order, keeping discovery order
    // within each, and keep only URLs the site's robots.txt allows
    // this agent to fetch.
    const merged: string[] = [];
    const inMerged = new Set<string>();
    const counts: Record<MapSourceName, number> = {
      sitemap: 0,
      walk: 0,
      robots: 0,
      commonPaths: 0,
      feeds: 0,
      certificateTransparency: 0,
    };
    const subdomains = new Set<string>(ctHosts.filter((host) => host !== seed.hostname));
    const consider = async (url: string, source: MapSourceName) => {
      if (inMerged.has(url) || merged.length >= limit) return;
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return;
      }
      if (!hostAllowed(parsed)) return;
      if (!(await this.robots.isAllowed(parsed))) return;
      inMerged.add(url);
      merged.push(url);
      counts[source] += 1;
      if (parsed.hostname !== seed.hostname) subdomains.add(parsed.hostname);
    };
    for (const url of sitemapUrls) await consider(url, 'sitemap');
    for (const url of robotsUrls) await consider(url, 'robots');
    for (const url of walked) await consider(url, 'walk');
    for (const url of commonPathUrls) await consider(url, 'commonPaths');
    for (const url of feedUrls) await consider(url, 'feeds');
    for (const url of ctUrls) await consider(url, 'certificateTransparency');

    const candidates =
      sitemapUrls.length +
      robotsUrls.length +
      walked.size +
      commonPathUrls.length +
      feedUrls.length +
      ctUrls.length;
    const truncated = walkTruncated || candidates > merged.length;
    return {
      url: rawUrl,
      count: merged.length,
      urls: merged,
      fromSitemap: counts.sitemap,
      fromWalk: counts.walk,
      fromRobots: counts.robots,
      fromCommonPaths: counts.commonPaths,
      fromFeeds: counts.feeds,
      fromCertificateTransparency: counts.certificateTransparency,
      subdomains: [...subdomains].sort(),
      truncated,
    };
  }

  private parses(url: string): boolean {
    try {
      new URL(url);
      return true;
    } catch {
      return false;
    }
  }

  // Probes the common paths and keeps the ones that answer with a
  // real page. Many sites answer every unknown path with a 200 and a
  // "not found" page (a soft 404); one deliberately unlikely path is
  // probed first, and when it answers 200 its title and size become
  // the fingerprint a common path must differ from to count.
  private async probeCommonPaths(origin: string): Promise<string[]> {
    const fingerprintOf = (body: string): { title: string; length: number } => {
      const $ = cheerio.load(body);
      return { title: $('title').first().text().trim().toLowerCase(), length: body.length };
    };
    let soft404: { title: string; length: number } | null = null;
    try {
      const probe = await this.fetchFn(`${origin}/pageglean-map-probe-not-a-page`, this.config);
      if (probe.status < 400) soft404 = fingerprintOf(probe.body);
    } catch {
      soft404 = null;
    }
    const found: string[] = [];
    // Four at a time: probing is a burst of small requests, and the
    // guarded fetcher's own limits still apply to each.
    for (let start = 0; start < COMMON_PATHS.length; start += 4) {
      const batch = COMMON_PATHS.slice(start, start + 4);
      const results = await Promise.all(
        batch.map(async (commonPath) => {
          const candidate = `${origin}${commonPath}`;
          try {
            if (!(await this.robots.isAllowed(new URL(candidate)))) return null;
            const page = await this.fetchFn(candidate, this.config);
            if (page.status >= 400) return null;
            if (soft404) {
              const fingerprint = fingerprintOf(page.body);
              const sameTitle = fingerprint.title === soft404.title;
              const sameSize =
                Math.abs(fingerprint.length - soft404.length) <=
                Math.max(64, soft404.length * 0.02);
              if (sameTitle && sameSize) return null;
            }
            return page.finalUrl;
          } catch {
            return null;
          }
        }),
      );
      for (const result of results) if (result) found.push(result);
    }
    return found;
  }

  // Reads the feeds the walked pages declared plus the conventional
  // feed paths, and returns each feed's own address and its item
  // links. A path that answers with an ordinary page is not a feed
  // and contributes nothing.
  private async readFeeds(origin: string, declaredFeeds: Set<string>): Promise<string[]> {
    const candidates = [
      ...declaredFeeds,
      ...FEED_PATHS.map((feedPath) => `${origin}${feedPath}`),
    ].slice(0, 12);
    const found: string[] = [];
    const seen = new Set<string>();
    const add = (url: string) => {
      if (!seen.has(url)) {
        seen.add(url);
        found.push(url);
      }
    };
    for (const candidate of candidates) {
      try {
        if (!(await this.robots.isAllowed(new URL(candidate)))) continue;
        const page = await this.fetchFn(candidate, this.config);
        if (page.status >= 400) continue;
        const items = parseFeedLinks(page.body, page.finalUrl);
        if (items === null) continue;
        add(page.finalUrl);
        for (const item of items) add(item);
      } catch {
        // One unreadable feed does not sink the others.
      }
    }
    return found;
  }
}
