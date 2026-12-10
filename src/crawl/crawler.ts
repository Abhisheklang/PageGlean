import { estimateTokens } from '../clean/tokens.js';
import type { AppConfig } from '../config.js';
import type { Job } from '../jobs/store.js';
import {
  budgetCapReached,
  budgetNote,
  scrapeIntoJobDetailed,
  type JobBudget,
} from '../jobs/work.js';
import { discoverSitemapUrls } from '../map/siteMap.js';
import type { ScrapeService } from '../scrape/service.js';
import { tagsForPage } from './tags.js';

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
  // A plain-language goal. When set, the crawl visits the queued pages
  // that look most relevant to the goal first, and each result page
  // carries its relevance score.
  goal?: string;
  // With a goal: stop early when no queued candidate scores at or
  // above this value (0 to 1).
  stopWhenScoreBelow?: number;
  budget?: JobBudget;
  // When true, each finished page gets tags from the deterministic
  // method in tags.ts, recorded on the page and on its snapshot.
  autoTag?: boolean;
}

// The goal scoring rule, kept deliberately plain: split the goal into
// words, drop the short and common ones, and a candidate's score is
// the share of the remaining goal words that appear as whole words in
// the text being scored (an anchor's text and the link's address words
// before a page is visited; the page's own title and headings after).
// No model is involved; the same inputs always give the same score.
const GOAL_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'about', 'from', 'that', 'this', 'what',
  'when', 'where', 'which', 'into', 'over', 'under', 'page', 'pages',
  'site', 'website', 'find', 'show', 'list', 'all', 'any', 'our', 'your',
  'their', 'its', 'are', 'was', 'were', 'has', 'have', 'had', 'will',
]);

export function tokeniseWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

export function goalTerms(goal: string): string[] {
  return [
    ...new Set(tokeniseWords(goal).filter((word) => word.length >= 3 && !GOAL_STOPWORDS.has(word))),
  ];
}

export function relevanceScore(terms: string[], texts: string[]): number {
  if (terms.length === 0) return 0;
  const present = new Set<string>();
  for (const text of texts) {
    for (const token of tokeniseWords(text)) present.add(token);
  }
  const hits = terms.filter((term) => present.has(term)).length;
  return Math.round((hits / terms.length) * 1000) / 1000;
}

function urlWords(url: string): string {
  try {
    const parsed = new URL(url);
    return decodeURIComponent(`${parsed.pathname} ${parsed.search}`)
      .split(/[^a-zA-Z0-9]+/)
      .join(' ');
  } catch {
    return '';
  }
}

function headingsOf(markdown: string): string[] {
  return markdown
    .split('\n')
    .filter((line) => line.startsWith('#'))
    .map((line) => line.replace(/^#+\s*/, ''));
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

  const terms = options.goal ? goalTerms(options.goal) : [];
  const goalActive = terms.length > 0;

  interface FrontierEntry {
    url: string;
    depth: number;
    // Visit order when a goal is set: higher is visited sooner. The
    // seed is pinned to the top so the crawl always starts where the
    // caller pointed it.
    priority: number;
    // The anchor text the link was found under, kept so the page
    // itself can be scored with it once fetched.
    anchorText: string;
    seq: number;
  }

  const visited = new Set<string>();
  const queue: FrontierEntry[] = [];
  let discoveryCapped = false;
  let seq = 0;
  const enqueue = (raw: string, depth: number, isSeed = false, anchorText = ''): void => {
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
    const priority = isSeed
      ? Number.POSITIVE_INFINITY
      : goalActive
        ? relevanceScore(terms, [anchorText, urlWords(url)])
        : 0;
    queue.push({ url, depth, priority, anchorText, seq: seq++ });
    job.totalDiscovered = visited.size;
  };

  // Takes the next page to visit: the highest priority entry, with
  // ties broken by discovery order. Without a goal every priority is
  // 0, so this is the breadth-first order the crawl has always used.
  const takeNext = (): FrontierEntry | undefined => {
    if (queue.length === 0) return undefined;
    let bestIndex = 0;
    for (let index = 1; index < queue.length; index += 1) {
      const candidate = queue[index] as FrontierEntry;
      const best = queue[bestIndex] as FrontierEntry;
      if (
        candidate.priority > best.priority ||
        (candidate.priority === best.priority && candidate.seq < best.seq)
      ) {
        bestIndex = index;
      }
    }
    return queue.splice(bestIndex, 1)[0];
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

  const startedAt = Date.now();
  while (queue.length > 0) {
    if (job.cancelRequested) {
      job.note = 'The crawl was cancelled.';
      break;
    }
    if (job.pages.length + job.failures.length >= options.maxPages) {
      job.budgetReached = 'maxPages';
      job.note = `The crawl stopped at the page limit of ${options.maxPages}. Increase the Maximum pages setting to crawl more of the site.`;
      break;
    }
    const cap = budgetCapReached(job, options.budget, startedAt);
    if (cap) {
      job.budgetReached = cap;
      job.note = budgetNote(cap, options.budget ?? {});
      break;
    }
    const item = takeNext();
    if (!item) break;
    // Sitemap entries join at depth 1 whatever the caller's depth limit
    // is; the limit still governs what is actually scraped.
    if (item.depth > options.maxDepth) continue;
    if (
      goalActive &&
      options.stopWhenScoreBelow !== undefined &&
      job.pages.length > 0 &&
      item.priority < options.stopWhenScoreBelow
    ) {
      job.note =
        `The crawl stopped because no queued page scored at or above ` +
        `${options.stopWhenScoreBelow} for the goal. Lower stopWhenScoreBelow to crawl further.`;
      break;
    }
    const detailed = await scrapeIntoJobDetailed(job, service, item.url);
    if (!detailed) continue;
    const { result } = detailed;
    job.tokensSpent = (job.tokensSpent ?? 0) + estimateTokens(result.markdown);
    if (goalActive) {
      const page = job.pages[job.pages.length - 1];
      if (page && page.url === item.url) {
        page.relevanceScore = relevanceScore(terms, [
          result.title ?? '',
          ...headingsOf(result.markdown),
          item.anchorText,
        ]);
      }
    }
    if (options.autoTag) {
      const page = job.pages[job.pages.length - 1];
      if (page && page.url === item.url) {
        const tags = tagsForPage(result.title, result.markdown);
        if (tags.length > 0) {
          page.tags = tags;
          if (result.snapshotId) await service.attachSnapshotTags(result.snapshotId, tags);
        }
      }
    }
    if (item.depth >= options.maxDepth) continue;
    for (const link of result.links) {
      if (!options.allowExternalLinks) {
        try {
          if (new URL(link).origin !== origin) continue;
        } catch {
          continue;
        }
      }
      enqueue(link, item.depth + 1, false, detailed.linkAnchors.get(link) ?? '');
    }
  }
}
