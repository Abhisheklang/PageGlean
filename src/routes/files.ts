import express, { type Express, type Request, type Response } from 'express';
import { z } from 'zod';
import { loadConfig, type AppConfig } from '../config.js';
import { ScrapeError } from '../guard/errors.js';
import { callerOf, visibleToCaller } from '../keys/auth.js';
import { parseFile, parseRawHtml, type ParseHints } from '../parse/parseFile.js';
import { parseRemoteUrl } from '../parse/remote.js';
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
//
// The same endpoint takes a JSON body instead of file bytes:
// {"url": "..."} parses a remote file (a PDF at a URL gets the
// document pipeline, fetched through the guarded fetcher), and
// {"html": "...", "baseUrl": "..."} parses raw HTML the caller
// already holds. Options ride in the JSON body, or as query
// parameters on a raw upload: pages=1,3-5 selects PDF pages,
// perPage=1 splits PDF markdown per page, ocr=1 asks for OCR on a
// scan or image, mode=caption describes an image instead of reading
// its text. A caller OCR key travels in the x-ocr-api-key header
// (with x-ocr-model naming the model), never in a URL.

export interface FileRoutesDeps {
  snapshots: SnapshotStore | null;
  parseMaxBytes: number;
  limiter: Limiter;
  gate: ConcurrencyGate;
  // The server configuration, for the guarded fetch behind a remote
  // file URL. Optional so older wiring still compiles; without it the
  // environment configuration is read, with this route's byte cap.
  config?: AppConfig;
}

const parseJsonRequest = z
  .object({
    url: z.string().min(1).max(4096).optional(),
    html: z.string().min(1).max(10 * 1024 * 1024).optional(),
    baseUrl: z.string().min(1).max(4096).optional(),
    filename: z.string().min(1).max(200).optional(),
    pages: z.array(z.number().int().min(1).max(100_000)).max(1000).optional(),
    perPage: z.boolean().optional(),
    ocr: z.boolean().optional(),
    mode: z.enum(['ocr', 'caption']).optional(),
  })
  .strict();

// "1,3-5" to [1, 3, 4, 5]. A malformed selection is a plain error,
// not a silently different set of pages.
export function parsePageSelection(raw: string): number[] {
  const pages: number[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    const range = /^(\d+)-(\d+)$/.exec(trimmed);
    if (range) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      if (from < 1 || to < from || to - from > 999) {
        throw new ScrapeError('INVALID_REQUEST', `The pages selection "${raw}" has a range that does not make sense. Send pages like pages=1,3-5.`);
      }
      for (let page = from; page <= to; page += 1) pages.push(page);
    } else if (/^\d+$/.test(trimmed) && Number(trimmed) >= 1) {
      pages.push(Number(trimmed));
    } else {
      throw new ScrapeError('INVALID_REQUEST', `The pages selection "${raw}" is not a list of page numbers. Send pages like pages=1,3-5.`);
    }
    if (pages.length > 1000) {
      throw new ScrapeError('INVALID_REQUEST', 'The pages selection names more than 1000 pages. Select fewer pages.');
    }
  }
  return pages;
}

function hintsFromRequest(request: Request): ParseHints {
  const query = request.query;
  const hints: ParseHints = {};
  if (typeof query.pages === 'string' && query.pages !== '') {
    hints.pages = parsePageSelection(query.pages);
  }
  if (query.perPage === '1' || query.perPage === 'true') hints.perPage = true;
  if (query.ocr === '1' || query.ocr === 'true') hints.ocr = true;
  if (query.ocr === '0' || query.ocr === 'false') hints.ocr = false;
  if (query.mode === 'ocr' || query.mode === 'caption') hints.mode = query.mode;
  else if (query.mode !== undefined) {
    throw new ScrapeError('INVALID_REQUEST', 'The mode parameter must be ocr or caption.');
  }
  const baseUrl = request.header('x-base-url');
  if (baseUrl) hints.baseUrl = baseUrl;
  const ocrKey = request.header('x-ocr-api-key');
  const ocrModel = request.header('x-ocr-model');
  if (ocrKey || ocrModel) {
    hints.callerVision = {
      ...(ocrKey ? { apiKey: ocrKey } : {}),
      ...(ocrModel ? { model: ocrModel } : {}),
    };
  }
  return hints;
}

export function registerFileRoutes(app: Express, deps: FileRoutesDeps): void {
  const { snapshots, parseMaxBytes, limiter, gate } = deps;

  app.post(
    '/api/parse',
    express.raw({ type: () => true, limit: parseMaxBytes }),
    async (request: Request, response: Response, next) => {
      if (!rateLimitOrReply(limiter, request, response)) return;
      if (!(await gate.acquire(request.signal))) {
        logEvent('warn', 'concurrency_limited', {
          requestId: requestIdOf(response),
          path: request.path,
          active: gate.active,
          queued: gate.queued,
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
        const hints = hintsFromRequest(request);
        const contentType = request.header('content-type') ?? '';
        let outcome;
        if (contentType.includes('application/json')) {
          // The JSON form: a remote file URL or raw HTML, with the
          // same options the query parameters carry on an upload.
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(body.toString('utf8'));
          } catch {
            throw new ScrapeError(
              'INVALID_REQUEST',
              'The JSON body does not parse. Send {"url": "..."} for a remote file or {"html": "..."} for raw HTML, or send file bytes with the file content type.',
            );
          }
          const parsed = parseJsonRequest.safeParse(parsedJson);
          if (!parsed.success) {
            throw new ScrapeError(
              'INVALID_REQUEST',
              'Send exactly one of url (a remote file to fetch and parse) or html (raw HTML to parse), with optional baseUrl, filename, pages, perPage, ocr and mode.',
            );
          }
          const { url, html, baseUrl, filename, pages, perPage, ocr, mode } = parsed.data;
          if ((url === undefined) === (html === undefined)) {
            throw new ScrapeError(
              'INVALID_REQUEST',
              'Send exactly one of url (a remote file to fetch and parse) or html (raw HTML to parse).',
            );
          }
          const merged: ParseHints = {
            ...hints,
            ...(baseUrl ? { baseUrl } : {}),
            ...(filename ? { filename } : {}),
            ...(pages ? { pages } : {}),
            ...(perPage !== undefined ? { perPage } : {}),
            ...(ocr !== undefined ? { ocr } : {}),
            ...(mode ? { mode } : {}),
          };
          if (html !== undefined) {
            outcome = parseRawHtml(html, merged.baseUrl ?? '');
          } else {
            const config = deps.config ?? { ...loadConfig(), parseMaxBytes };
            outcome = await parseRemoteUrl(url as string, config, merged);
          }
        } else {
          outcome = await parseFile(body, {
            ...hints,
            filename: request.header('x-filename'),
            contentType,
          });
        }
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
      'Send a PDF, DOCX, XLSX, CSV, XML, JSON, HTML, plain text or image file as the request body, or a JSON body with a url or html field.',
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
