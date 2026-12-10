import type { Express, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { ScrapeError } from '../guard/errors.js';
import {
  appendToPagesFile,
  quarryRecordFromPage,
  toJsonl,
  type QuarryRecord,
} from '../integrations/quarry.js';
import type { JobStore } from '../jobs/store.js';
import { callerOf, visibleToCaller } from '../keys/auth.js';
import { logEvent } from '../security/log.js';
import type { SnapshotStore } from '../snapshots/store.js';
import {
  describeIssues,
  methodNotAllowed,
  rateLimitOrReply,
  requestIdOf,
  type Limiter,
} from './shared.js';

// The Quarry export endpoint: POST /api/export/quarry turns stored
// results (a finished crawl or batch job's pages, or a list of
// snapshot IDs) into Quarry page records and returns them as JSON
// Lines, ready to save as a Quarry data/pages.jsonl. When the
// operator has configured PAGEGLEAN_QUARRY_PAGES_PATH, the records
// are also appended to that file, skipping addresses already in it.
// Quarry is a separate project with its own repository and its own
// build step; this endpoint is the documented handoff between the
// two, not a PageGlean indexing feature.

const exportRequest = z
  .object({
    jobId: z.string().min(1, 'The jobId field is empty.').optional(),
    snapshotIds: z
      .array(z.string().min(1, 'A snapshot ID is empty.'))
      .min(1, 'Send at least one snapshot ID.')
      .max(100, 'An export takes at most 100 snapshots at once.')
      .optional(),
  })
  .strict()
  .refine((body) => (body.jobId === undefined) !== (body.snapshotIds === undefined), {
    message: 'Send exactly one of jobId or snapshotIds.',
  });

export interface ExportRouteDeps {
  config: AppConfig;
  jobStore: JobStore;
  snapshots: SnapshotStore | null;
  limiter: Limiter;
}

export function registerExportRoutes(app: Express, deps: ExportRouteDeps): void {
  app.post(
    '/api/export/quarry',
    async (request: Request, response: Response, next: NextFunction) => {
      const requestId = requestIdOf(response);
      try {
        if (!rateLimitOrReply(deps.limiter, request, response)) return;
        const parsed = exportRequest.safeParse(request.body);
        if (!parsed.success) {
          logEvent('warn', 'validation_failed', { requestId, path: request.path });
          throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
        }

        const records: QuarryRecord[] = [];
        const caller = callerOf(response);
        if (parsed.data.jobId) {
          const job = deps.jobStore.get(parsed.data.jobId);
          if (!job || !visibleToCaller(caller, job.ownerKeyId)) {
            throw new ScrapeError(
              'JOB_NOT_FOUND',
              'No job with that ID is stored. Jobs are kept in memory for a limited time after they finish.',
              404,
            );
          }
          if (job.status !== 'done') {
            throw new ScrapeError(
              'JOB_NOT_DONE',
              `That job is ${job.status}, so it has no finished pages to export yet. Wait for it to finish and export again.`,
              400,
            );
          }
          for (const page of job.pages) {
            records.push(
              quarryRecordFromPage({ url: page.finalUrl, title: page.title, markdown: page.markdown }),
            );
          }
        } else if (parsed.data.snapshotIds) {
          if (!deps.snapshots) {
            throw new ScrapeError(
              'SNAPSHOTS_DISABLED',
              'The snapshot archive is turned off on this server (PAGEGLEAN_SNAPSHOTS=0), so there are no snapshots to export.',
              404,
            );
          }
          for (const id of parsed.data.snapshotIds) {
            const stored = await deps.snapshots.get(id);
            if (!stored || !visibleToCaller(caller, stored.meta.ownerKeyId)) {
              throw new ScrapeError(
                'SNAPSHOT_NOT_FOUND',
                `No snapshot with the ID ${id} is stored. List the stored snapshots with GET /api/snapshots.`,
                404,
              );
            }
            records.push(
              quarryRecordFromPage({
                url: stored.meta.url,
                title: null,
                markdown: stored.markdown,
              }),
            );
          }
        }

        // One record per address: the first result for an address
        // wins, matching the dedupe Quarry's build step applies.
        const byUrl = new Map<string, QuarryRecord>();
        for (const record of records) {
          if (!byUrl.has(record.url)) byUrl.set(record.url, record);
        }
        const deduped = [...byUrl.values()];

        let written = false;
        let appended = 0;
        let skippedDuplicates = 0;
        if (deps.config.quarryPagesPath) {
          try {
            const outcome = await appendToPagesFile(deps.config.quarryPagesPath, deduped);
            appended = outcome.appended;
            skippedDuplicates = outcome.skippedDuplicates;
            written = true;
          } catch {
            throw new ScrapeError(
              'EXPORT_WRITE_FAILED',
              'The records could not be appended to the Quarry pages file named by PAGEGLEAN_QUARRY_PAGES_PATH. Check that it names a writable file or its directory, or unset it and file the returned records by hand.',
              500,
            );
          }
        }

        logEvent('info', 'quarry_export', {
          requestId,
          count: deduped.length,
          written,
          appended,
        });
        response.json({
          count: deduped.length,
          records: deduped,
          jsonl: toJsonl(deduped),
          written,
          appended,
          skippedDuplicates,
        });
      } catch (error) {
        next(error);
      }
    },
  );
  app.all('/api/export/quarry', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', 'Send a JSON body with a jobId or snapshotIds.'),
  );
}
