import type { Request, Response } from 'express';
import { z } from 'zod';
import { logEvent } from '../security/log.js';

// Helpers shared by every API route module: the request ID, the caller
// key used for rate limiting, the error body shape, and the wording of
// validation failures. One home for them keeps every endpoint's errors
// in the same shape.

export function requestIdOf(response: Response): string {
  return String(response.locals.requestId ?? 'unknown');
}

// Callers are keyed by the address on the socket, never by a forwarding
// header, which any caller can write anything into.
export function sourceKey(request: Request): string {
  const address = request.socket.remoteAddress ?? 'unknown';
  return address.replace(/^::ffff:/, '');
}

export function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      if (issue.code === 'unrecognized_keys') {
        const keys = (issue as { keys?: string[] }).keys ?? [];
        return `The field ${keys.join(', ')} is not part of this API.`;
      }
      return issue.message;
    })
    .join(' ');
}

export function sendError(
  response: Response,
  status: number,
  code: string,
  message: string,
): void {
  response.status(status).json({
    error: { code, message, requestId: requestIdOf(response) },
  });
}

export function sendTooMany(
  response: Response,
  retryAfterSeconds: number,
  message: string,
  code = 'RATE_LIMITED',
): void {
  response
    .status(429)
    .setHeader('Retry-After', String(retryAfterSeconds))
    .json({ error: { code, message, requestId: requestIdOf(response) } });
}

export function methodNotAllowed(
  request: Request,
  response: Response,
  allowed: string,
  endpoint: string,
): void {
  response
    .status(405)
    .setHeader('Allow', allowed)
    .json({
      error: {
        code: 'METHOD_NOT_ALLOWED',
        message: endpoint
          ? `This endpoint only accepts ${allowed}. ${endpoint}`
          : `This endpoint only accepts ${allowed}.`,
        requestId: requestIdOf(response),
      },
    });
}

// The per-source request rate limit, shared by every POST endpoint. When
// it trips, the 429 and its log line are written here and the caller
// stops.
export interface Limiter {
  check(key: string): { allowed: boolean; retryAfterSeconds: number };
}

export function rateLimitOrReply(
  limiter: Limiter,
  request: Request,
  response: Response,
): boolean {
  const limit = limiter.check(sourceKey(request));
  if (limit.allowed) return true;
  logEvent('warn', 'rate_limited', {
    requestId: requestIdOf(response),
    path: request.path,
    source: sourceKey(request),
  });
  response
    .status(429)
    .setHeader('Retry-After', String(limit.retryAfterSeconds))
    .json({
      error: {
        code: 'RATE_LIMITED',
        message:
          'Too many requests from this address. Wait for the time in the Retry-After header and try again.',
        requestId: requestIdOf(response),
      },
    });
  return false;
}
