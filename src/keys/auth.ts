import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AppConfig } from '../config.js';
import { logEvent } from '../security/log.js';
import { authFailKey, type TierLimits } from '../security/tiers.js';
import { requestIdOf, sendError, sendTooMany, sourceKey } from '../routes/shared.js';
import { parsePresentedKey, type ApiKeyStore, type KeyScope } from './store.js';

// Authentication for the API platform. Two credentials exist:
//
// - A pg- key, presented in the Authorization header as a Bearer
//   token or in the X-API-Key header. Keys in URLs or query strings
//   are never read, so a key cannot leak into a log through an
//   address. Each key carries scopes, and each data route names the
//   one scope it needs.
// - The operator's admin token, which signs the dashboard in. A
//   sign-in exchanges the token for a short lived session cookie;
//   the token itself is never stored by the page.
//
// Enforcement depends on PAGEGLEAN_REQUIRE_KEYS. With it on, every
// data route needs a valid key with the matching scope, or an admin
// session. With it off, routes are open as they were before keys
// existed, but a presented key is still verified: a bad key fails
// rather than being silently ignored, and a good key is metered and
// limited exactly as it is when keys are required.

export const SESSION_COOKIE = 'pg_admin';
export const SESSION_LIFETIME_MS = 30 * 60 * 1000;

export interface Caller {
  keyId: string | null;
  scopes: KeyScope[] | null;
  viaAdmin: boolean;
}

export const ANONYMOUS_CALLER: Caller = { keyId: null, scopes: null, viaAdmin: false };

export function callerOf(response: Response): Caller {
  const locals = response.locals as { caller?: Caller };
  return locals.caller ?? ANONYMOUS_CALLER;
}

// Who may see an owned object (a job, a snapshot, a monitor, a
// schedule): the operator's admin session sees everything, and so
// does an anonymous caller on an open server, because there is only
// one operator in this build. An object created without a key (open
// mode, the dashboard, a schedule's own run) carries a null owner and
// is visible to every caller for the same reason. The one separation
// keys add is between key holders: a caller presenting key A must
// not read, list or delete what key B created, so routes answer 404
// for another key's objects, exactly as if they did not exist.
export function visibleToCaller(caller: Caller, ownerKeyId: string | null | undefined): boolean {
  if (caller.viaAdmin) return true;
  if (caller.keyId === null) return true;
  if (ownerKeyId === null || ownerKeyId === undefined) return true;
  return ownerKeyId === caller.keyId;
}

function setCaller(response: Response, caller: Caller): void {
  (response.locals as { caller?: Caller }).caller = caller;
}

export class SessionStore {
  private readonly sessions = new Map<string, { expiresAt: number }>();

  create(now: number = Date.now()): string {
    const id = randomBytes(32).toString('hex');
    this.sessions.set(id, { expiresAt: now + SESSION_LIFETIME_MS });
    return id;
  }

  valid(id: string | null, now: number = Date.now()): boolean {
    if (!id) return false;
    const session = this.sessions.get(id);
    if (!session) return false;
    if (session.expiresAt <= now) {
      this.sessions.delete(id);
      return false;
    }
    return true;
  }

  drop(id: string | null): void {
    if (id) this.sessions.delete(id);
  }
}

export function sessionIdFrom(request: Request): string | null {
  const header = request.header('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === SESSION_COOKIE) return rest.join('=') || null;
  }
  return null;
}

export function sessionCookieHeader(id: string, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE}=${id}`,
    'HttpOnly',
    'Path=/api',
    'SameSite=Strict',
    `Max-Age=${Math.floor(SESSION_LIFETIME_MS / 1000)}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearedSessionCookieHeader(secure: boolean): string {
  const parts = [`${SESSION_COOKIE}=`, 'HttpOnly', 'Path=/api', 'SameSite=Strict', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

// Compares a presented token with the configured admin token without
// a length or prefix timing signal: both sides are hashed first, so
// the comparison always runs over 32 bytes.
export function adminTokenMatches(presented: string, configured: string | null): boolean {
  if (!configured) return false;
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(configured).digest();
  return timingSafeEqual(a, b);
}

// The credential a request presents, before any verification: a pg-
// key from either header, an admin token from the Bearer header, or
// nothing. A Bearer value that is not a pg- key is treated as an
// admin token presentation only on the key management routes; on
// data routes it is simply an unknown key.
export function presentedCredential(request: Request): string | null {
  const authorization = request.header('authorization');
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match) return (match[1] as string).trim();
    return null;
  }
  const apiKey = request.header('x-api-key');
  if (apiKey) return apiKey.trim();
  return null;
}

const ROUTE_SCOPES: Array<{ pattern: RegExp; scope: KeyScope }> = [
  { pattern: /^\/api\/snapshots\/[^/]+\/reextract$/, scope: 'extract' },
  { pattern: /^\/api\/scrape$/, scope: 'scrape' },
  { pattern: /^\/api\/snapshots(\/.*)?$/, scope: 'scrape' },
  { pattern: /^\/api\/extract$/, scope: 'extract' },
  { pattern: /^\/api\/compare$/, scope: 'extract' },
  { pattern: /^\/api\/infer-schema$/, scope: 'extract' },
  { pattern: /^\/api\/entities$/, scope: 'extract' },
  { pattern: /^\/api\/ask$/, scope: 'scrape' },
  { pattern: /^\/api\/recipes(\/.*)?$/, scope: 'extract' },
  { pattern: /^\/api\/pick(\/.*)?$/, scope: 'extract' },
  { pattern: /^\/api\/export(\/.*)?$/, scope: 'scrape' },
  { pattern: /^\/api\/crawl(\/.*)?$/, scope: 'crawl' },
  { pattern: /^\/api\/batch(\/.*)?$/, scope: 'batch' },
  { pattern: /^\/api\/map$/, scope: 'map' },
  { pattern: /^\/api\/search$/, scope: 'search' },
  { pattern: /^\/api\/parse$/, scope: 'parse' },
  { pattern: /^\/api\/speech$/, scope: 'scrape' },
  { pattern: /^\/api\/monitors(\/.*)?$/, scope: 'scrape' },
  { pattern: /^\/api\/schedules(\/.*)?$/, scope: 'scrape' },
  { pattern: /^\/api\/jobs$/, scope: 'scrape' },
  { pattern: /^\/api\/browser(\/.*)?$/, scope: 'scrape' },
  { pattern: /^\/api\/config\/summary$/, scope: 'scrape' },
];

export function scopeForRoute(path: string): KeyScope | null {
  for (const entry of ROUTE_SCOPES) {
    if (entry.pattern.test(path)) return entry.scope;
  }
  return null;
}

// Paths that do their own authentication or carry no caller data:
// key management, the dashboard session, and the published spec.
const AUTH_EXEMPT_PREFIXES = ['/api/keys', '/api/admin', '/api/openapi.json'];

export interface AuthDeps {
  config: AppConfig;
  store: ApiKeyStore;
  sessions: SessionStore;
  tiers: TierLimits;
}

export function createAuthMiddleware(deps: AuthDeps) {
  const { config, store, sessions, tiers } = deps;

  return async (request: Request, response: Response, next: NextFunction): Promise<void> => {
    if (
      !request.path.startsWith('/api/') ||
      AUTH_EXEMPT_PREFIXES.some((prefix) => request.path.startsWith(prefix))
    ) {
      next();
      return;
    }
    const requestId = requestIdOf(response);
    const source = sourceKey(request);

    // The dashboard's admin session is a full credential: the
    // operator who runs the server is not scoped by their own keys.
    if (sessions.valid(sessionIdFrom(request))) {
      setCaller(response, { keyId: null, scopes: null, viaAdmin: true });
      next();
      return;
    }

    const presented = presentedCredential(request);
    if (!presented) {
      if (!config.requireKeys) {
        setCaller(response, ANONYMOUS_CALLER);
        next();
        return;
      }
      logEvent('warn', 'auth_missing_key', { requestId, path: request.path, source });
      sendError(
        response,
        401,
        'UNAUTHORIZED',
        'This server requires an API key. Send your pg- key in the Authorization header as a Bearer token. Keys are created in the dashboard.',
      );
      return;
    }

    const failKey = authFailKey(source, parsePresentedKey(presented)?.id ?? null);
    if (tiers.authFail.exceeded(failKey)) {
      sendTooMany(
        response,
        tiers.authFail.retryAfterSeconds(failKey),
        'Too many failed key attempts. Wait for the time in the Retry-After header and try again.',
      );
      return;
    }

    const outcome = await store.verify(presented);
    if ('failure' in outcome) {
      tiers.authFail.record(failKey);
      logEvent('warn', 'auth_failed', {
        requestId,
        path: request.path,
        source,
        reason: outcome.failure,
      });
      sendError(
        response,
        401,
        'UNAUTHORIZED',
        'That API key was not accepted. Check the key and try again, or create a new one in the dashboard.',
      );
      return;
    }

    const { record } = outcome;
    const scope = scopeForRoute(request.path);
    if (scope && !record.scopes.includes(scope)) {
      logEvent('warn', 'auth_scope_denied', {
        requestId,
        path: request.path,
        source,
        keyId: record.id,
        scope,
      });
      sendError(
        response,
        403,
        'FORBIDDEN',
        `This key does not carry the ${scope} scope this endpoint needs. Create a key with that scope in the dashboard, or use a key that has it.`,
      );
      return;
    }

    const minute = store.checkMinute(record);
    if (!minute.allowed) {
      logEvent('warn', 'key_rate_limited', { requestId, source, keyId: record.id });
      sendTooMany(
        response,
        minute.retryAfterSeconds,
        `This key is past its limit of ${record.rateLimitPerMinute} requests per minute. Wait for the time in the Retry-After header and try again.`,
      );
      return;
    }

    if (store.quotaExceeded(record)) {
      logEvent('warn', 'key_quota_exceeded', { requestId, source, keyId: record.id });
      sendTooMany(
        response,
        store.quotaRetryAfterSeconds(),
        `This key has used its monthly quota of ${record.monthlyQuota} requests. The quota resets on the first of next month.`,
        'QUOTA_EXCEEDED',
      );
      return;
    }

    store.recordUse(record);
    setCaller(response, { keyId: record.id, scopes: record.scopes, viaAdmin: false });
    next();
  };
}

// How a key management request proves it is the operator: an admin
// session cookie, or the admin token itself as a Bearer credential.
// A pg- key never manages keys, whatever scopes it carries; the
// admin-read scope is the one exception, and only for reads.
export type AdminProof =
  | { kind: 'session' }
  | { kind: 'token' }
  | { kind: 'admin-read-key'; keyId: string }
  | null;

export async function adminProof(
  request: Request,
  deps: AuthDeps,
  options: { allowReadKey: boolean },
): Promise<AdminProof> {
  const { config, store, sessions } = deps;
  if (sessions.valid(sessionIdFrom(request))) return { kind: 'session' };
  const presented = presentedCredential(request);
  if (!presented) return null;
  if (adminTokenMatches(presented, config.adminToken)) return { kind: 'token' };
  if (options.allowReadKey && parsePresentedKey(presented)) {
    const outcome = await store.verify(presented);
    if ('record' in outcome && outcome.record.scopes.includes('admin-read')) {
      return { kind: 'admin-read-key', keyId: outcome.record.id };
    }
  }
  return null;
}
