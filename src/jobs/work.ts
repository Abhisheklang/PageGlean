import { estimateTokens } from '../clean/tokens.js';
import { ScrapeError } from '../guard/errors.js';
import type { ScrapeResult, ScrapeService } from '../scrape/service.js';
import type { Job } from './store.js';

// Scrapes one URL into a job's results. A scrape that throws (blocked
// address, robots refusal, fetch failure) and a scrape that answers with
// an HTTP error status both land in the job's failure list with the
// reason, never silently dropped: a crawl or batch that hides its
// failures would report a tidier site than the one that is really there.
export async function scrapeIntoJob(
  job: Job,
  service: ScrapeService,
  url: string,
): Promise<ScrapeResult | null> {
  let result: ScrapeResult;
  try {
    result = await service.scrape(url, { ownerKeyId: job.ownerKeyId });
  } catch (error) {
    if (error instanceof ScrapeError) {
      job.failures.push({ url, code: error.code, error: error.message });
    } else {
      job.failures.push({
        url,
        code: 'INTERNAL',
        error: 'Something went wrong inside PageGlean while reading this page.',
      });
    }
    return null;
  }
  if (result.status >= 400) {
    job.failures.push({
      url,
      code: 'HTTP_ERROR',
      status: result.status,
      error: `The page answered HTTP ${result.status}, so it is listed as a failure instead of a result.`,
    });
    return null;
  }
  job.pages.push({
    url,
    finalUrl: result.finalUrl,
    status: result.status,
    title: result.title,
    markdown: result.markdown,
    ...(result.snapshotId ? { snapshotId: result.snapshotId } : {}),
  });
  return result;
}

// What a job run learns from one successful page scrape beyond the
// public result: the page's link anchors, which the crawler uses when
// scoring candidates for a goal.
export interface DetailedScrape {
  result: ScrapeResult;
  linkAnchors: Map<string, string>;
}

// The detailed form of scrapeIntoJob: same recording, same failure
// handling, but the caller also gets the scrape's link anchors.
export async function scrapeIntoJobDetailed(
  job: Job,
  service: ScrapeService,
  url: string,
): Promise<DetailedScrape | null> {
  let internal;
  try {
    internal = await service.scrapeInternal(url, { ownerKeyId: job.ownerKeyId });
  } catch (error) {
    if (error instanceof ScrapeError) {
      job.failures.push({ url, code: error.code, error: error.message });
    } else {
      job.failures.push({
        url,
        code: 'INTERNAL',
        error: 'Something went wrong inside PageGlean while reading this page.',
      });
    }
    return null;
  }
  const result = internal.result;
  if (result.status >= 400) {
    job.failures.push({
      url,
      code: 'HTTP_ERROR',
      status: result.status,
      error: `The page answered HTTP ${result.status}, so it is listed as a failure instead of a result.`,
    });
    return null;
  }
  job.pages.push({
    url,
    finalUrl: result.finalUrl,
    status: result.status,
    title: result.title,
    markdown: result.markdown,
    ...(result.snapshotId ? { snapshotId: result.snapshotId } : {}),
  });
  return { result, linkAnchors: internal.linkAnchors };
}

// A budget a crawl or batch job runs under. A crawl's maxPages is a
// budget of the same kind and lives on the crawl options; these two
// caps are shared by both job kinds.
export interface JobBudget {
  maxTokens?: number;
  maxDurationMs?: number;
}

// Returns the name of the budget cap the job has reached, or null.
export function budgetCapReached(
  job: Job,
  budget: JobBudget | undefined,
  startedAt: number,
): 'maxTokens' | 'maxDurationMs' | null {
  if (!budget) return null;
  if (budget.maxTokens !== undefined && (job.tokensSpent ?? 0) >= budget.maxTokens) {
    return 'maxTokens';
  }
  if (budget.maxDurationMs !== undefined && Date.now() - startedAt >= budget.maxDurationMs) {
    return 'maxDurationMs';
  }
  return null;
}

export function budgetNote(cap: 'maxTokens' | 'maxDurationMs', budget: JobBudget): string {
  if (cap === 'maxTokens') {
    return `The job stopped because it reached its token budget of ${budget.maxTokens} estimated tokens. The results gathered so far are included.`;
  }
  return `The job stopped because it reached its time budget of ${budget.maxDurationMs} ms. The results gathered so far are included.`;
}

// A batch is the crawl job machinery with the link following removed:
// the caller names every URL, and each one is scraped in order.
export async function runBatch(
  job: Job,
  service: ScrapeService,
  urls: string[],
  budget?: JobBudget,
): Promise<void> {
  const startedAt = Date.now();
  job.totalDiscovered = urls.length;
  for (const url of urls) {
    if (job.cancelRequested) {
      job.note = 'The batch was cancelled.';
      break;
    }
    const cap = budgetCapReached(job, budget, startedAt);
    if (cap) {
      job.budgetReached = cap;
      job.note = budgetNote(cap, budget ?? {});
      break;
    }
    const result = await scrapeIntoJob(job, service, url);
    if (result) {
      job.tokensSpent = (job.tokensSpent ?? 0) + estimateTokens(result.markdown);
    }
  }
}
