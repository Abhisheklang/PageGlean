import express, { type Express, type Request, type Response } from 'express';
import { ScrapeError } from '../guard/errors.js';
import { callerOf, visibleToCaller } from '../keys/auth.js';
import { parseFile } from '../parse/parseFile.js';
import type { SnapshotStore } from '../snapshots/store.js';
import type { ConcurrencyGate } from '../security/inbound.js';
import { logEvent } from '../security/log.js';
import {
  methodNotAllowed,
  rateLimitOrReply,
  requestIdOf,
  sendError,
  sourceKey,
  type Limiter,
} from './shared.js';

// The file endpoints: parsing an uploaded file, and reading the
// snapshot archive. An upload arrives as the raw request body with its
// content type, not as a form, so no multipart parser is needed and the
// size limit is a plain byte cap. The file is parsed in memory and never
// written to disk or kept after the response.

export interface FileRoutesDeps {
  snapshots: SnapshotStore | null;
  parseMaxBytes: number;
  limiter: Limiter;
  gate: ConcurrencyGate;
}

export function registerFileRoutes(app: Express, deps: FileRoutesDeps): void {
  const { snapshots, parseMaxBytes, limiter, gate } = deps;

  app.post(
    '/api/parse',
    express.raw({ type: () => true, limit: parseMaxBytes }),
    async (request: Request, response: Response, next) => {
      if (!rateLimitOrReply(limiter, request, response)) return;
      if (!gate.tryAcquire()) {
        logEvent('warn', 'concurrency_limited', {
          requestId: requestIdOf(response),
          path: request.path,
          active: gate.active,
          source: sourceKey(request),
        });
        response
          .status(429)
          .setHeader('Retry-After', '5')
          .json({
            error: {
              code: 'TOO_MANY_CONCURRENT',
              message: 'The server is busy with other work. Try again in a few seconds.',
              requestId: requestIdOf(response),
            },
          });
        return;
      }
      try {
        const body = request.body as Buffer | undefined;
        if (!body || !Buffer.isBuffer(body) || body.length === 0) {
          throw new ScrapeError(
            'EMPTY_FILE',
            'No file arrived. Send the file bytes as the request body, for example with curl --data-binary @file.pdf and a Content-Type of application/pdf.',
          );
        }
        const filenameHeader = request.header('x-filename');
        const outcome = await parseFile(body, {
          filename: filenameHeader,
          contentType: request.header('content-type'),
        });
        logEvent('info', 'file_parsed', {
          requestId: requestIdOf(response),
          format: outcome.format,
          bytes: body.length,
        });
        response.json(outcome);
      } catch (error) {
        next(error);
      } finally {
        gate.release();
      }
    },
  );
  app.all('/api/parse', (request: Request, response: Response) =>
    methodNotAllowed(
      request,
      response,
      'POST',
      'Send a PDF, HTML or plain text file as the request body.',
    ),
  );

  app.get('/api/snapshots', async (request: Request, response: Response, next) => {
    try {
      if (!snapshots) {
        sendError(
          response,
          404,
          'SNAPSHOTS_DISABLED',
          'The snapshot archive is turned off on this server (PAGEGLEAN_SNAPSHOTS=0), so there is nothing to list.',
        );
        return;
      }
      const rawLimit = Number(request.query.limit ?? 100);
      const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.trunc(rawLimit))) : 100;
      const caller = callerOf(response);
      const items = (await snapshots.list(limit))
        .filter((meta) => visibleToCaller(caller, meta.ownerKeyId))
        .map(({ ownerKeyId: _owner, ...meta }) => meta);
      response.json({
        snapshots: items,
        count: items.length,
        bytesUsed: snapshots.bytesUsed,
        bytesCap: snapshots.bytesCap,
      });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/snapshots/:id', async (request: Request, response: Response, next) => {
    try {
      if (!snapshots) {
        sendError(
          response,
          404,
          'SNAPSHOTS_DISABLED',
          'The snapshot archive is turned off on this server (PAGEGLEAN_SNAPSHOTS=0).',
        );
        return;
      }
      const stored = await snapshots.get(String(request.params.id ?? ''));
      if (!stored || !visibleToCaller(callerOf(response), stored.meta.ownerKeyId)) {
        sendError(
          response,
          404,
          'SNAPSHOT_NOT_FOUND',
          'No snapshot with that ID is stored. List the stored snapshots with GET /api/snapshots.',
        );
        return;
      }
      const { ownerKeyId: _owner, ...meta } = stored.meta;
      response.json({ ...meta, markdown: stored.markdown });
    } catch (error) {
      next(error);
    }
  });

  // The archived raw HTML is served as a download with a plain text
  // content type, never as a page from this origin: archived HTML is
  // untrusted content from other sites.
  app.get('/api/snapshots/:id/html', async (request: Request, response: Response, next) => {
    try {
      if (!snapshots) {
        sendError(
          response,
          404,
          'SNAPSHOTS_DISABLED',
          'The snapshot archive is turned off on this server (PAGEGLEAN_SNAPSHOTS=0).',
        );
        return;
      }
      const stored = await snapshots.get(String(request.params.id ?? ''));
      if (!stored || !visibleToCaller(callerOf(response), stored.meta.ownerKeyId)) {
        sendError(
          response,
          404,
          'SNAPSHOT_NOT_FOUND',
          'No snapshot with that ID is stored. List the stored snapshots with GET /api/snapshots.',
        );
        return;
      }
      response
        .status(200)
        .setHeader('Content-Type', 'text/plain; charset=utf-8')
        .setHeader('Content-Disposition', `attachment; filename="snapshot-${stored.meta.id}.html"`)
        .send(stored.html);
    } catch (error) {
      next(error);
    }
  });

  app.all('/api/snapshots', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET', ''),
  );
  app.all('/api/snapshots/:id', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET', ''),
  );
  app.all('/api/snapshots/:id/html', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET', ''),
  );
}
