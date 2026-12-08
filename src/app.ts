import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { AppConfig } from './config.js';
import { ScrapeError } from './guard/errors.js';
import { ScrapeService } from './scrape/service.js';
import { securityHeaders } from './security/headers.js';
import { ConcurrencyGate, RateLimiter } from './security/inbound.js';
import { logEvent } from './security/log.js';

// Strict on purpose: a body carrying fields this API does not define is
// refused, not silently trimmed, so a caller can never smuggle a setting
// (a private-address switch, say) past the server in an extra field.
const scrapeRequest = z
  .object({
    url: z
      .string({ required_error: 'Send a JSON body with a url field.' })
      .min(1, 'The url field is empty. Send a full web address.')
      .max(4096, 'The url is longer than 4096 characters. Send a shorter address.'),
  })
  .strict();

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      if (issue.code === 'unrecognized_keys') {
        const keys = (issue as { keys?: string[] }).keys ?? [];
        return `The field ${keys.join(', ')} is not part of this API. Send only a url field.`;
      }
      return issue.message;
    })
    .join(' ');
}

function requestIdOf(response: Response): string {
  return String(response.locals.requestId ?? 'unknown');
}

function sourceKey(request: Request): string {
  const address = request.socket.remoteAddress ?? 'unknown';
  return address.replace(/^::ffff:/, '');
}

interface BodyParserError extends Error {
  type?: string;
  status?: number;
}

export function createApp(config: AppConfig): express.Express {
  const app = express();
  const service = new ScrapeService(config);
  const rateLimiter = new RateLimiter(config.rateLimitMax, config.rateLimitWindowMs);
  const gate = new ConcurrencyGate(config.maxConcurrentScrapes);

  app.disable('x-powered-by');

  app.use((request: Request, response: Response, next: NextFunction) => {
    const requestId = randomUUID();
    response.locals.requestId = requestId;
    response.setHeader('X-Request-Id', requestId);
    const startedAt = Date.now();
    const source = sourceKey(request);
    response.on('finish', () => {
      if (request.path.startsWith('/api/')) {
        logEvent('info', 'request_completed', {
          requestId,
          method: request.method,
          path: request.path,
          status: response.statusCode,
          durationMs: Date.now() - startedAt,
          source,
        });
      }
    });
    next();
  });

  app.use(securityHeaders);
  app.use(express.json({ limit: '32kb' }));

  const publicDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'public',
  );
  // cacheControl off so the header middleware's no-store on the page
  // itself is not overwritten by the static sender.
  app.use(express.static(publicDir, { index: 'index.html', cacheControl: false }));

  // Liveness only. Version and dependency detail are not served here;
  // callers learn nothing from this endpoint beyond "the process is up".
  app.get('/health', (_request: Request, response: Response) => {
    response.json({ ok: true });
  });
  app.all('/health', (_request: Request, response: Response) => {
    response
      .status(405)
      .setHeader('Allow', 'GET')
      .json({
        error: {
          code: 'METHOD_NOT_ALLOWED',
          message: 'This endpoint only accepts GET.',
          requestId: requestIdOf(response),
        },
      });
  });

  app.post('/api/scrape', async (request: Request, response: Response, next: NextFunction) => {
    const requestId = requestIdOf(response);
    const limit = rateLimiter.check(sourceKey(request));
    if (!limit.allowed) {
      logEvent('warn', 'rate_limited', { requestId, path: request.path, source: sourceKey(request) });
      response
        .status(429)
        .setHeader('Retry-After', String(limit.retryAfterSeconds))
        .json({
          error: {
            code: 'RATE_LIMITED',
            message: 'Too many requests from this address. Wait for the time in the Retry-After header and try again.',
            requestId,
          },
        });
      return;
    }
    if (!gate.tryAcquire()) {
      logEvent('warn', 'concurrency_limited', {
        requestId,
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
            message: 'The server is busy with other scrapes. Try again in a few seconds.',
            requestId,
          },
        });
      return;
    }
    try {
      const parsed = scrapeRequest.safeParse(request.body);
      if (!parsed.success) {
        logEvent('warn', 'validation_failed', { requestId, path: request.path });
        throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
      }
      const result = await service.scrape(parsed.data.url);
      response.json(result);
    } catch (error) {
      next(error);
    } finally {
      gate.release();
    }
  });
  app.all('/api/scrape', (_request: Request, response: Response) => {
    response
      .status(405)
      .setHeader('Allow', 'POST')
      .json({
        error: {
          code: 'METHOD_NOT_ALLOWED',
          message: 'This endpoint only accepts POST.',
          requestId: requestIdOf(response),
        },
      });
  });

  app.use((_request: Request, response: Response) => {
    response.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'That route does not exist. The scrape endpoint is POST /api/scrape.',
        requestId: requestIdOf(response),
      },
    });
  });

  app.use((error: unknown, request: Request, response: Response, _next: NextFunction) => {
    const requestId = requestIdOf(response);
    if (error instanceof ScrapeError) {
      if (error.code === 'BLOCKED_ADDRESS') {
        // The hostname is the caller's own input; the resolved address is
        // deliberately not logged with it beyond this event existing.
        let host = 'unparseable';
        try {
          host = new URL(String((request.body as { url?: unknown } | undefined)?.url ?? '')).hostname;
        } catch {
          host = 'unparseable';
        }
        logEvent('warn', 'ssrf_blocked', {
          requestId,
          host,
          source: sourceKey(request),
          ...error.logFields,
        });
      } else if (error.httpStatus >= 500) {
        logEvent('error', 'scrape_failed', { requestId, code: error.code });
      }
      response
        .status(error.httpStatus)
        .json({ error: { code: error.code, message: error.message, requestId } });
      return;
    }
    const bodyError = error as BodyParserError;
    if (bodyError?.type === 'entity.too.large') {
      logEvent('warn', 'body_too_large', { requestId, path: request.path });
      response.status(413).json({
        error: {
          code: 'PAYLOAD_TOO_LARGE',
          message: 'The request body is larger than 32 KB. A scrape request only needs a url field.',
          requestId,
        },
      });
      return;
    }
    if (error instanceof SyntaxError || bodyError?.type === 'entity.parse.failed') {
      logEvent('warn', 'validation_failed', { requestId, path: request.path });
      response.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: 'The request body was not valid JSON. Send a JSON object with a url field.',
          requestId,
        },
      });
      return;
    }
    // The real error is written to the server log with the request ID.
    // The caller gets the ID and nothing else internal.
    logEvent('error', 'server_error', {
      requestId,
      errorName: error instanceof Error ? error.name : 'Unknown',
      detail: error instanceof Error ? error.message : String(error),
    });
    response.status(500).json({
      error: {
        code: 'INTERNAL',
        message: 'Something went wrong inside PageGlean. Try again, and if it keeps happening, quote the request ID from this response to whoever runs the server.',
        requestId,
      },
    });
  });

  return app;
}
