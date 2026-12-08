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
    result = await service.scrape(url);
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

// A batch is the crawl job machinery with the link following removed:
// the caller names every URL, and each one is scraped in order.
export async function runBatch(job: Job, service: ScrapeService, urls: string[]): Promise<void> {
  job.totalDiscovered = urls.length;
  for (const url of urls) {
    if (job.cancelRequested) {
      job.note = 'The batch was cancelled.';
      break;
    }
    await scrapeIntoJob(job, service, url);
  }
}
