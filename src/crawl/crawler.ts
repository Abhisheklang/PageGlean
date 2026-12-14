import { estimateTokens } from '../clean/tokens.js';
import type { AppConfig } from '../config.js';
import type { CrawlFrontierState, FrontierEntryState, Job } from '../jobs/store.js';
import {
  budgetCapReached,
  budgetNote,
  scrapeIntoJobDetailed,
  type JobBudget,
} from '../jobs/work.js';
import { discoverSitemapUrls, isSameOrSubdomain, MapService } from '../map/siteMap.js';
import { RobotsCache } from '../net/robots.js';
import type { ScrapeService } from '../scrape/service.js';
import { tagsForPage } from './tags.js';

// The crawler. The frontier starts with the seed and the site's
// sitemap URLs; every page is scraped through the ordinary scrape
// pipeline, so the address guard, robots rules and per-host spacing
// all apply to crawled pages exactly as they do to a single scrape.
// Links are followed on the seed's origin unless the caller widens
// the scope to subdomains, named domains or everywhere.
//
// The frontier order is the caller's strategy:
//   bfs         discovery order, shallow pages first;
//   dfs         deepest queued page first, ties by discovery order;
//   best-first  highest priority first: goal relevance when a goal is
//               set, otherwise shallow pages that many read pages
//               link to;
//   adaptive    best-first with a goal, plus two stopping rules: it
//               stops when recent pages and the best queued candidate
//               both score under the threshold, and it does not follow
//               links out of a page that scored zero past the first
//               level. A goal with no strategy named means best-first,
//               which is what goal crawls have always done.
//
// Pages run one at a time by default. A caller may raise the
// concurrency, with a separate per-domain cap so one host is never
// hit harder than the caller said, and a per-domain delay between
// page starts that also honours the crawl-delay robots.txt asks for.
//
// The frontier is checkpointed onto the job as the crawl runs, so a
// paused or restarted crawl resumes with the same queue, the same
// visited set and the same budget counters. Pages in flight when the
// crawl stopped are queued again on resume unless their result was
// already recorded.

export type CrawlStrategy = 'bfs' | 'dfs' | 'best-first' | 'adaptive';

export interface PathBudget {
  // A glob pattern matched against the whole URL, as with the
  // include and exclude patterns.
  pattern: string;
  // The most pages matching the pattern this crawl reads.
  maxPages: number;
}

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
  // above this value (0 to 1). Best-first and adaptive crawls only.
  stopWhenScoreBelow?: number;
  budget?: JobBudget;
  // When true, each finished page gets tags from the deterministic
  // method in tags.ts, recorded on the page and on its snapshot.
  autoTag?: boolean;
  // Frontier order. Defaults to best-first with a goal, bfs without.
  strategy?: CrawlStrategy;
  // How many pages scrape at once, and how many of those may be on
  // one domain. Both default to 1: a crawl is a guest on the site it
  // reads unless the caller says otherwise.
  concurrency?: number;
  perDomainConcurrency?: number;
  // The least time between page starts on one domain, in
  // milliseconds. A larger crawl-delay in robots.txt wins, up to a
  // one-minute cap the crawl notes when it applies.
  crawlDelayMs?: number;
  // Per-path page budgets, checked before a page is taken.
  pathBudgets?: PathBudget[];
  // Follow links onto subdomains of the seed host, or onto these
  // named domains and their subdomains, without opening the crawl to
  // the whole web.
  allowSubdomains?: boolean;
  allowedDomains?: string[];
  // Seed from the sitemap (the default), crawl only the seed and the
  // sitemap without following links, or also seed from the common
  // paths most sites have.
  useSitemap?: boolean;
  sitemapOnly?: boolean;
  seedFromCommonPaths?: boolean;
  // The most URLs this crawl tracks, under the operator's cap.
  maxDiscovered?: number;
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

// The seed's priority: above every scored candidate, and finite so
// the frontier survives being written to JSON.
const SEED_PRIORITY = 1_000_000_000;
// The most a robots crawl-delay can slow a crawl. A site asking for
// more is honoured up to here and the crawl notes the cap, rather
// than a job sitting for hours between pages.
const MAX_ROBOTS_DELAY_MS = 60_000;

export async function runCrawl(
  job: Job,
  service: ScrapeService,
  config: AppConfig,
  seedRaw: string,
  options: CrawlOptions,
  onCheckpoint?: () => void,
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
  const strategy: CrawlStrategy =
    options.strategy ?? (goalActive ? 'best-first' : 'bfs');
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 1, 32));
  const perDomainConcurrency = Math.max(
    1,
    Math.min(options.perDomainConcurrency ?? 1, concurrency),
  );
  const maxDiscovered = Math.max(
    1,
    Math.min(options.maxDiscovered ?? config.crawlMaxDiscovered, config.crawlMaxDiscovered),
  );
  const pathBudgets = (options.pathBudgets ?? []).map((budget) => ({
    pattern: budget.pattern,
    maxPages: budget.maxPages,
    regexp: patternToRegExp(budget.pattern),
  }));
  const allowedDomains = (options.allowedDomains ?? []).map((domain) =>
    domain.toLowerCase().replace(/^\./, ''),
  );

  const inScope = (url: string): boolean => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.origin === origin) return true;
    if (options.allowExternalLinks) return true;
    if (options.allowSubdomains && isSameOrSubdomain(parsed.hostname, seed.hostname)) {
      return true;
    }
    return allowedDomains.some((domain) => isSameOrSubdomain(parsed.hostname, domain));
  };

  // Frontier state, restored from the job when this run is a resume.
  const saved = job.frontier;
  const queue: FrontierEntryState[] = [];
  const inFlight = new Map<string, FrontierEntryState>();
  const visited = new Set<string>(saved?.visited ?? []);
  const entryByUrl = new Map<string, FrontierEntryState>();
  let seq = saved?.seq ?? 0;
  let discoveryCapped = saved?.discoveryCapped ?? false;
  const pathCounts = new Map<string, number>(Object.entries(saved?.pathCounts ?? {}));
  let skippedByPathBudget = saved?.skippedByPathBudget ?? 0;
  const recentScores: number[] = [...(saved?.recentScores ?? [])];
  const bankedElapsedMs = saved?.elapsedMs ?? 0;
  const segmentStartedAt = Date.now();
  let prunedByAdaptive = 0;
  let robotsDelayCapped = false;

  if (job.note && job.note.includes('paused')) delete job.note;

  const recordedUrls = new Set<string>([
    ...job.pages.map((page) => page.url),
    ...job.failures.map((failure) => failure.url),
  ]);

  const restoreEntry = (entry: FrontierEntryState): void => {
    if (recordedUrls.has(entry.url) || entryByUrl.has(entry.url)) return;
    const clean: FrontierEntryState = {
      url: entry.url,
      depth: entry.depth,
      priority: Number.isFinite(entry.priority) ? entry.priority : 0,
      anchorText: entry.anchorText ?? '',
      seq: entry.seq,
      indegree: entry.indegree ?? 0,
    };
    queue.push(clean);
    entryByUrl.set(clean.url, clean);
    visited.add(clean.url);
  };
  if (saved) {
    // In-flight pages go back first: they were already chosen once.
    for (const entry of saved.inFlight) restoreEntry(entry);
    for (const entry of saved.queue) restoreEntry(entry);
  }

  const checkpoint = (): void => {
    const state: CrawlFrontierState = {
      queue: [...queue],
      inFlight: [...inFlight.values()],
      visited: [...visited],
      seq,
      seeded: true,
      discoveryCapped,
      pathCounts: Object.fromEntries(pathCounts),
      skippedByPathBudget,
      elapsedMs: bankedElapsedMs + (Date.now() - segmentStartedAt),
      recentScores: recentScores.slice(-10),
    };
    job.frontier = state;
    job.totalDiscovered = visited.size;
    onCheckpoint?.();
  };

  const enqueue = (raw: string, depth: number, isSeed = false, anchorText = ''): void => {
    const url = normalize(raw);
    if (!url) return;
    const existing = entryByUrl.get(url);
    if (existing) {
      // Another read page links here: one more vote for best-first.
      existing.indegree += 1;
      return;
    }
    if (visited.has(url)) return;
    // The patterns govern what the crawl discovers. The seed is the
    // caller's own starting point and is always crawled.
    if (!isSeed && !matches(url)) return;
    if (visited.size >= maxDiscovered) {
      discoveryCapped = true;
      return;
    }
    visited.add(url);
    const priority = isSeed
      ? SEED_PRIORITY
      : goalActive
        ? relevanceScore(terms, [anchorText, urlWords(url)])
        : 1 / (1 + depth);
    const entry: FrontierEntryState = {
      url,
      depth,
      priority,
      anchorText,
      seq: seq++,
      indegree: 0,
    };
    queue.push(entry);
    entryByUrl.set(url, entry);
    job.totalDiscovered = visited.size;
  };

  if (!saved?.seeded) {
    enqueue(seed.toString(), 0, true);

    if (options.useSitemap !== false) {
      // Sitemap URLs join the queue at depth 1, inside the crawl's
      // scope: the sitemap is the site's own list of what it wants
      // read, including the sitemaps robots.txt declares.
      const robots = new RobotsCache(config);
      const declared = await robots.sitemapUrls(origin).catch(() => [] as string[]);
      const sitemapUrls = await discoverSitemapUrls(origin, config, undefined, declared);
      for (const candidate of sitemapUrls) {
        const parsed = normalize(candidate);
        if (!parsed || !inScope(parsed)) continue;
        enqueue(parsed, 1);
      }
    }
    if (options.seedFromCommonPaths) {
      const mapped = await new MapService(config)
        .map(seed.toString(), 50, {
          sources: {
            sitemap: false,
            robots: false,
            walk: false,
            commonPaths: true,
            feeds: false,
            certificateTransparency: false,
          },
        })
        .catch(() => null);
      for (const candidate of mapped?.urls ?? []) enqueue(candidate, 1);
    }
    if (discoveryCapped) {
      job.note = `The crawl found more URLs than the ${maxDiscovered} it tracks, so only the first ${maxDiscovered} were queued.`;
    }
    checkpoint();
  }

  // Per-domain start spacing: the caller's delay, raised to the
  // robots crawl-delay when the site asks for more.
  const robotsCache = new RobotsCache(config);
  const domainDelayMs = new Map<string, Promise<number>>();
  const resolvedDelayMs = new Map<string, number>();
  const delayFor = (entryOrigin: string): Promise<number> => {
    let pending = domainDelayMs.get(entryOrigin);
    if (!pending) {
      pending = (async () => {
        const callerDelay = options.crawlDelayMs ?? 0;
        const robotsDelay = await robotsCache.crawlDelayMs(entryOrigin).catch(() => null);
        if (robotsDelay !== null && robotsDelay > MAX_ROBOTS_DELAY_MS) {
          robotsDelayCapped = true;
        }
        const delay = Math.max(callerDelay, Math.min(robotsDelay ?? 0, MAX_ROBOTS_DELAY_MS));
        resolvedDelayMs.set(entryOrigin, delay);
        return delay;
      })();
      domainDelayMs.set(entryOrigin, pending);
    }
    return pending;
  };
  const lastStartByHost = new Map<string, number>();
  const activeByHost = new Map<string, number>();

  const effectivePriority = (entry: FrontierEntryState): number =>
    entry.priority + Math.min(entry.indegree, 10) * 0.01;

  // Frontier order for the strategy. Returns a negative number when
  // a should be taken before b.
  const compareEntries = (a: FrontierEntryState, b: FrontierEntryState): number => {
    if (a.priority >= SEED_PRIORITY || b.priority >= SEED_PRIORITY) {
      return b.priority - a.priority;
    }
    switch (strategy) {
      case 'dfs':
        return b.depth - a.depth || a.seq - b.seq;
      case 'best-first':
      case 'adaptive':
        return effectivePriority(b) - effectivePriority(a) || a.seq - b.seq;
      default:
        return a.seq - b.seq;
    }
  };

  let stopped: string | null = null;
  const stopWith = (note: string, budgetReached?: string): void => {
    if (stopped) return;
    stopped = note;
    job.note = note;
    if (budgetReached) job.budgetReached = budgetReached;
  };

  // Workers wait on this when the frontier has nothing eligible for
  // them right now (per-domain cap or delay) but other workers may
  // still discover pages.
  let waiters: Array<() => void> = [];
  const notify = (): void => {
    const pending = waiters;
    waiters = [];
    for (const wake of pending) wake();
  };
  const waitForChange = (timeoutMs: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });

  const completedCount = (): number => job.pages.length + job.failures.length;

  const worker = async (): Promise<void> => {
    for (;;) {
      if (stopped) return;
      if (job.cancelRequested) {
        stopWith('The crawl was cancelled.');
        return;
      }
      if (job.pauseRequested) {
        stopWith('The crawl is paused. Resume it to carry on from where it stopped.');
        return;
      }
      if (completedCount() + inFlight.size >= options.maxPages) {
        if (inFlight.size === 0 && queue.length > 0) {
          stopWith(
            `The crawl stopped at the page limit of ${options.maxPages}. Increase the Maximum pages setting to crawl more of the site.`,
            'maxPages',
          );
        }
        if (queue.length === 0 && inFlight.size === 0) return;
        await waitForChange(50);
        continue;
      }
      const cap = budgetCapReached(
        job,
        options.budget,
        segmentStartedAt - bankedElapsedMs,
      );
      if (cap) {
        stopWith(budgetNote(cap, options.budget ?? {}), cap);
        return;
      }
      if (queue.length === 0) {
        if (inFlight.size === 0) return;
        await waitForChange(50);
        continue;
      }

      // Pick the first eligible entry in strategy order. Entries past
      // the depth limit or over a path budget are dropped for good;
      // entries held back by a per-domain cap or delay stay queued.
      const ordered = [...queue].sort(compareEntries);
      let chosen: FrontierEntryState | null = null;
      let earliestRetryMs = 50;
      for (const candidate of ordered) {
        // Another worker may have claimed or dropped this entry
        // while this one waited on a domain delay lookup.
        if (!queue.includes(candidate)) continue;
        if (candidate.depth > options.maxDepth) {
          queue.splice(queue.indexOf(candidate), 1);
          entryByUrl.delete(candidate.url);
          continue;
        }
        const overBudget = pathBudgets.find(
          (budget) =>
            budget.regexp.test(candidate.url) &&
            (pathCounts.get(budget.pattern) ?? 0) >= budget.maxPages,
        );
        if (overBudget) {
          queue.splice(queue.indexOf(candidate), 1);
          entryByUrl.delete(candidate.url);
          skippedByPathBudget += 1;
          continue;
        }
        let host = '';
        let entryOrigin = origin;
        try {
          const parsed = new URL(candidate.url);
          host = parsed.host;
          entryOrigin = parsed.origin;
        } catch {
          continue;
        }
        if ((activeByHost.get(host) ?? 0) >= perDomainConcurrency) continue;
        const delay = await delayFor(entryOrigin);
        const lastStart = lastStartByHost.get(host) ?? 0;
        const waitMs = lastStart + delay - Date.now();
        if (delay > 0 && lastStart > 0 && waitMs > 0) {
          earliestRetryMs = Math.min(earliestRetryMs === 50 ? waitMs : earliestRetryMs, waitMs);
          continue;
        }
        chosen = candidate;
        break;
      }
      if (!chosen) {
        if (inFlight.size === 0 && queue.length === 0) return;
        // Nothing eligible right now: every queued page is held by a
        // per-domain cap or a start delay, or the queue emptied while
        // scanning. Wait for a page to finish or the delay to pass.
        await waitForChange(Math.max(10, Math.min(earliestRetryMs, 1000)));
        continue;
      }

      // Goal stopping rules, checked against the best candidate the
      // strategy would take next.
      if (
        goalActive &&
        (strategy === 'best-first' || strategy === 'adaptive') &&
        options.stopWhenScoreBelow !== undefined &&
        job.pages.length > 0 &&
        chosen.priority < SEED_PRIORITY &&
        chosen.priority < options.stopWhenScoreBelow &&
        inFlight.size === 0
      ) {
        stopWith(
          `The crawl stopped because no queued page scored at or above ` +
            `${options.stopWhenScoreBelow} for the goal. Lower stopWhenScoreBelow to crawl further.`,
        );
        return;
      }
      if (
        strategy === 'adaptive' &&
        goalActive &&
        job.pages.length >= 3 &&
        inFlight.size === 0 &&
        chosen.priority < SEED_PRIORITY
      ) {
        const threshold = options.stopWhenScoreBelow ?? 0.1;
        const recent = recentScores.slice(-3);
        const mean = recent.reduce((sum, score) => sum + score, 0) / Math.max(1, recent.length);
        if (recent.length >= 3 && mean < threshold && chosen.priority < threshold) {
          stopWith(
            `The adaptive crawl stopped because the last ${recent.length} pages averaged ` +
              `${Math.round(mean * 1000) / 1000} for the goal and no queued page scored at or ` +
              `above ${threshold}. Lower stopWhenScoreBelow to crawl further.`,
          );
          return;
        }
      }

      // Claim the entry. The scan above awaited delay lookups, so
      // another worker may have taken this same entry meanwhile, or
      // filled the page limit, a path budget, the per-domain cap or
      // the domain delay. Re-check each synchronously; only the
      // worker that removes the entry from the queue scrapes it.
      const chosenIndex = queue.indexOf(chosen);
      if (chosenIndex < 0) continue;
      let host = '';
      let chosenOrigin = origin;
      try {
        const parsed = new URL(chosen.url);
        host = parsed.host;
        chosenOrigin = parsed.origin;
      } catch {
        host = '';
      }
      const delay = resolvedDelayMs.get(chosenOrigin) ?? 0;
      const delayWaitMs = (lastStartByHost.get(host) ?? 0) + delay - Date.now();
      if (
        completedCount() + inFlight.size >= options.maxPages ||
        (activeByHost.get(host) ?? 0) >= perDomainConcurrency ||
        pathBudgets.some(
          (budget) =>
            budget.regexp.test(chosen.url) &&
            (pathCounts.get(budget.pattern) ?? 0) >= budget.maxPages,
        )
      ) {
        await waitForChange(25);
        continue;
      }
      if (delay > 0 && lastStartByHost.has(host) && delayWaitMs > 0) {
        await waitForChange(Math.min(delayWaitMs, 1000));
        continue;
      }
      queue.splice(chosenIndex, 1);
      inFlight.set(chosen.url, chosen);
      activeByHost.set(host, (activeByHost.get(host) ?? 0) + 1);
      lastStartByHost.set(host, Date.now());
      for (const budget of pathBudgets) {
        if (budget.regexp.test(chosen.url)) {
          pathCounts.set(budget.pattern, (pathCounts.get(budget.pattern) ?? 0) + 1);
        }
      }
      checkpoint();

      try {
        const detailed = await scrapeIntoJobDetailed(job, service, chosen.url);
        if (detailed) {
          const { result } = detailed;
          job.tokensSpent = (job.tokensSpent ?? 0) + estimateTokens(result.markdown);
          const page = job.pages[job.pages.length - 1];
          const ownPage = page && page.url === chosen.url ? page : undefined;
          let pageScore: number | null = null;
          if (goalActive) {
            pageScore = relevanceScore(terms, [
              result.title ?? '',
              ...headingsOf(result.markdown),
              chosen.anchorText,
            ]);
            if (ownPage) ownPage.relevanceScore = pageScore;
            recentScores.push(pageScore);
          }
          if (options.autoTag && ownPage) {
            const tags = tagsForPage(result.title, result.markdown);
            if (tags.length > 0) {
              ownPage.tags = tags;
              if (result.snapshotId) await service.attachSnapshotTags(result.snapshotId, tags);
            }
          }
          const followLinks =
            !options.sitemapOnly &&
            chosen.depth < options.maxDepth &&
            !(
              strategy === 'adaptive' &&
              goalActive &&
              pageScore === 0 &&
              chosen.depth >= 1
            );
          if (
            strategy === 'adaptive' &&
            goalActive &&
            pageScore === 0 &&
            chosen.depth >= 1 &&
            chosen.depth < options.maxDepth &&
            !options.sitemapOnly
          ) {
            prunedByAdaptive += result.links.length;
          }
          if (followLinks) {
            for (const link of result.links) {
              if (!inScope(link)) continue;
              enqueue(link, chosen.depth + 1, false, detailed.linkAnchors.get(link) ?? '');
            }
          }
        }
      } finally {
        inFlight.delete(chosen.url);
        entryByUrl.delete(chosen.url);
        activeByHost.set(host, Math.max(0, (activeByHost.get(host) ?? 1) - 1));
        checkpoint();
        notify();
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  if (!stopped && skippedByPathBudget > 0) {
    job.note =
      `The crawl skipped ${skippedByPathBudget} page${skippedByPathBudget === 1 ? '' : 's'} ` +
      'because a per-path budget was full.';
  }
  if (!stopped && prunedByAdaptive > 0 && !job.note) {
    job.note =
      `The adaptive crawl did not follow ${prunedByAdaptive} link` +
      `${prunedByAdaptive === 1 ? '' : 's'} out of pages that scored zero for the goal.`;
  }
  if (robotsDelayCapped && !job.note) {
    job.note =
      'A robots.txt crawl-delay longer than one minute was honoured up to one minute between pages.';
  }
  checkpoint();
}
