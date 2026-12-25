import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, ProxyAgent, buildConnector, fetch as undiciFetch } from 'undici';
import type { LookupAddress } from 'node:dns';
import type { AppConfig } from '../config.js';
import { ScrapeError } from '../guard/errors.js';
import { validateUrl } from '../guard/checkUrl.js';
import { isBlockedAddress } from '../guard/ipRules.js';
import { cookieHeaderFor, type CookieInput } from '../scrape/options.js';
import { decodeBody } from './decode.js';

export interface FetchedPage {
  status: number;
  finalUrl: string;
  contentType: string;
  body: string;
}

export interface FetchedBytes {
  status: number;
  finalUrl: string;
  contentType: string;
  bytes: Buffer;
  // A small allowlisted slice of the response headers, lower-cased:
  // enough for block detection, retry timing and cache freshness.
  // Set-Cookie and anything credential-shaped never leaves the fetcher.
  headers: Record<string, string>;
  etag?: string;
  lastModified?: string;
}

// Per-request caller controls for one guarded fetch. Headers arrive
// already allowlisted by scrape/options; cookies arrive scoped and
// are re-filtered per hop, so a redirect to another host drops them.
export interface FetchControls {
  headers?: Record<string, string>;
  cookies?: Required<CookieInput>[];
  userAgent?: string;
  referer?: string;
  locale?: string;
  // One caller-supplied proxy for this fetch, credentials included.
  // It is used for the connection and never logged or returned.
  proxy?: string;
  conditional?: { etag?: string; lastModified?: string };
}

const KEPT_RESPONSE_HEADERS = [
  'content-type',
  'etag',
  'last-modified',
  'retry-after',
  'cf-mitigated',
  'www-authenticate',
  'server',
  'cache-control',
  'expires',
];

// One entry per validation a fetch performs, reported to an optional
// trace callback: the URL about to be fetched, which redirect hop it
// is, and whether the address guard allowed it. Privacy mode uses this
// to show a caller exactly which hosts a scrape contacted and what the
// guard decided for each.
export interface FetchTraceEntry {
  url: string;
  hop: number;
  decision: 'allowed' | 'blocked';
}

export type FetchTrace = (entry: FetchTraceEntry) => void;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function proxyFor(url: URL, env: NodeJS.ProcessEnv): string | undefined {
  const noProxy = (env.NO_PROXY ?? env.no_proxy ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '');
  const host = url.hostname.toLowerCase();
  const bypassed = noProxy.some(
    (entry) => entry === '*' || host === entry || host.endsWith(`.${entry.replace(/^\./, '')}`),
  );
  if (bypassed) return undefined;
  if (url.protocol === 'https:') return env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy;
  return env.HTTP_PROXY ?? env.http_proxy;
}

const proxyAgentCache = new Map<string, ProxyAgent>();

function dispatcherFor(url: URL, env: NodeJS.ProcessEnv): ProxyAgent | undefined {
  const proxy = proxyFor(url, env);
  if (!proxy) return undefined;
  let agent = proxyAgentCache.get(proxy);
  if (!agent) {
    agent = new ProxyAgent(proxy);
    proxyAgentCache.set(proxy, agent);
  }
  return agent;
}

// Builds a dispatcher that resolves the URL's hostname only to the
// addresses the guard already validated. The connection goes to one of
// those addresses, while the hostname itself is untouched, so the Host
// header, the TLS server name and certificate verification all still use
// the real name. A DNS answer that changes after validation is never
// consulted.
function bindingDispatcher(addresses: string[]): Agent {
  const validated: LookupAddress[] = addresses.map((address) => ({
    address,
    family: isIP(address),
  }));
  const connector = buildConnector({
    lookup: (_hostname, options, callback) => {
      const family = (options as { family?: number }).family;
      const pool = family ? validated.filter((entry) => entry.family === family) : validated;
      if (pool.length === 0) {
        const error = new Error('No validated address for this connection.') as NodeJS.ErrnoException;
        error.code = 'ENOTFOUND';
        callback(error, []);
        return;
      }
      if ((options as { all?: boolean }).all) {
        callback(null, pool);
      } else {
        const first = pool[0] as LookupAddress;
        callback(null, first.address, first.family);
      }
    },
  });
  return new Agent({ connect: connector });
}

// Chooses the dispatcher for one hop: the shared proxy agent when a
// proxy applies, otherwise a binding agent that connects only to the
// validated addresses. Only the binding agent is closed afterwards;
// the proxy agent is cached and shared.
function hopDispatcher(
  url: URL,
  addresses: string[],
  env: NodeJS.ProcessEnv,
  proxyOverride?: string,
): { dispatcher: Agent | ProxyAgent | undefined; close: () => Promise<void> } {
  if (proxyOverride) {
    let agent = proxyAgentCache.get(proxyOverride);
    if (!agent) {
      agent = new ProxyAgent(proxyOverride);
      proxyAgentCache.set(proxyOverride, agent);
    }
    return { dispatcher: agent, close: async () => undefined };
  }
  const proxy = dispatcherFor(url, env);
  if (proxy) return { dispatcher: proxy, close: async () => undefined };
  if (addresses.length === 0) return { dispatcher: undefined, close: async () => undefined };
  const binding = bindingDispatcher(addresses);
  return {
    dispatcher: binding,
    close: async () => {
      await binding.close().catch(() => undefined);
    },
  };
}

// A caller-supplied proxy is a destination the server connects to, so
// it goes through the same address policy as a page: internal names
// and non-public addresses are refused unless the operator allowed
// private addresses. The proxy then resolves the target name itself,
// as any proxy does; the target URL is still validated hop by hop
// before the request is handed over. Credentials in the proxy address
// stay in memory and in the ProxyAgent, nowhere else.
export async function validateProxy(proxy: string, config: AppConfig): Promise<void> {
  let url: URL;
  try {
    url = new URL(proxy);
  } catch {
    throw new ScrapeError('INVALID_REQUEST', 'A proxy value does not parse as a URL.');
  }
  if (config.allowPrivateAddresses) return;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const internal =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.home.arpa') ||
    host === 'metadata.google.internal';
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else if (internal || !host.includes('.')) {
    addresses = [];
  } else {
    try {
      addresses = (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
    } catch {
      throw new ScrapeError('FETCH_FAILED', 'A caller-supplied proxy host could not be resolved, so it was not used.', 502);
    }
  }
  const policy = { allowBenchmarkRange: config.allowBenchmarkRange };
  if (addresses.length === 0 || addresses.some((a) => isBlockedAddress(a, policy))) {
    throw new ScrapeError(
      'BLOCKED_ADDRESS',
      'A caller-supplied proxy points at a private or reserved network address, so it was not used. PageGlean connects to public proxy addresses only.',
    );
  }
}

export interface GuardedPostResult {
  status: number;
}

// POSTs a JSON body through the same guard as a fetch: the URL is
// validated, the connection binds to the validated addresses, and no
// redirect is followed (a webhook receiver that redirects is
// recorded by its status, not chased). Used for webhook delivery,
// which is the one place PageGlean sends data out.
export async function postGuardedJson(
  rawUrl: string,
  body: string,
  headers: Record<string, string>,
  config: AppConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<GuardedPostResult> {
  const { url, addresses } = await validateUrl(rawUrl, {
    allowPrivate: config.allowPrivateAddresses,
    allowBenchmarkRange: config.allowBenchmarkRange,
  });
  const { dispatcher, close } = hopDispatcher(url, addresses, env);
  try {
    const response = await undiciFetch(url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(config.webhookTimeoutMs),
      dispatcher,
      headers: {
        'user-agent': config.userAgent,
        'content-type': 'application/json',
        ...headers,
      },
      body,
    });
    // The receiver's body is read only to free the connection, and
    // capped like any other body.
    if (response.body) {
      const reader = response.body.getReader();
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > 64 * 1024) {
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
    }
    return { status: response.status };
  } catch {
    throw new ScrapeError(
      'FETCH_FAILED',
      `The webhook receiver at ${url.hostname} could not be reached.`,
      502,
    );
  } finally {
    await close();
  }
}

function timeoutError(config: AppConfig): ScrapeError {
  return new ScrapeError(
    'FETCH_FAILED',
    `The page did not finish loading within the ${Math.round(config.fetchTimeoutMs / 1000)} second limit, so it was not read. Try a lighter page, or try again later.`,
    502,
  );
}

function fetchError(url: URL): ScrapeError {
  return new ScrapeError(
    'FETCH_FAILED',
    `The page at ${url.hostname} could not be fetched. Check that the site is up and try again.`,
    502,
  );
}

// Reads a response body as a stream and stops the moment it grows past
// the limit, so an oversized response is refused on the wire instead of
// after being downloaded and decompressed in full. Bytes are counted as
// they arrive, after decompression, which is the size the response
// actually expands to.
async function readBodyWithLimit(response: Response, maxBodyBytes: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBodyBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ScrapeError(
        'FETCH_FAILED',
        `The page is larger than the ${maxBodyBytes} byte limit, so it was not read. Raise the limit in the server code if you run PageGlean yourself.`,
        502,
      );
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

// Fetches a URL by hand so every step stays visible: each hop goes through
// validation, the whole chain shares one deadline, direct connections use
// only the addresses validation approved, and the body is capped while it
// streams in. Error messages stay generic on purpose: the platform error
// underneath can name internal addresses and ports, and callers never see
// it. This raw form returns the body as bytes; fetchGuarded below decodes
// it as text for the callers that read pages.
export async function fetchGuardedBytes(
  rawUrl: string,
  config: AppConfig,
  env: NodeJS.ProcessEnv = process.env,
  trace?: FetchTrace,
  controls: FetchControls = {},
): Promise<FetchedBytes> {
  if (controls.proxy) await validateProxy(controls.proxy, config);
  const deadline = Date.now() + config.fetchTimeoutMs;
  let current = rawUrl;
  let firstHost: string | null = null;

  for (let hop = 0; hop <= config.maxRedirects; hop++) {
    let validated;
    try {
      validated = await validateUrl(current, {
        allowPrivate: config.allowPrivateAddresses,
        allowBenchmarkRange: config.allowBenchmarkRange,
      });
    } catch (error) {
      if (error instanceof ScrapeError) {
        error.logFields = { ...error.logFields, hop };
        trace?.({ url: current, hop, decision: 'blocked' });
      }
      throw error;
    }
    const { url, addresses } = validated;
    trace?.({ url: url.toString(), hop, decision: 'allowed' });

    // When a proxy is in play the proxy resolves the name itself, so
    // address binding cannot apply to that hop; the guard has validated
    // the addresses the local resolver returned for the name. Direct
    // connections always bind to the validated set.
    if (firstHost === null) firstHost = url.hostname.toLowerCase();
    const { dispatcher, close } = hopDispatcher(url, addresses, env, controls.proxy);

    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw timeoutError(config);
      const signal = AbortSignal.timeout(remaining);

      let response: Response;
      try {
        // Caller headers travel only to the host the caller named:
        // a redirect elsewhere keeps the plain negotiation headers
        // and drops custom ones, cookies are re-scoped per hop, and
        // the referer and cache validators ride the first hop only.
        const sameHost = url.hostname.toLowerCase() === firstHost;
        const requestHeaders: Record<string, string> = {
          'user-agent': controls.userAgent ?? config.userAgent,
          accept: 'text/html, application/xhtml+xml, text/plain;q=0.9, */*;q=0.5',
          'accept-language': controls.locale ?? 'en',
        };
        if (sameHost && controls.headers) Object.assign(requestHeaders, controls.headers);
        if (controls.cookies && controls.cookies.length > 0) {
          const cookie = cookieHeaderFor(controls.cookies, url);
          if (cookie) requestHeaders.cookie = cookie;
        }
        if (hop === 0 && controls.referer) requestHeaders.referer = controls.referer;
        if (hop === 0 && controls.conditional?.etag) {
          requestHeaders['if-none-match'] = controls.conditional.etag;
        }
        if (hop === 0 && controls.conditional?.lastModified) {
          requestHeaders['if-modified-since'] = controls.conditional.lastModified;
        }
        response = await undiciFetch(url, {
          method: 'GET',
          redirect: 'manual',
          signal,
          dispatcher,
          headers: requestHeaders,
        });
      } catch {
        throw signal.aborted ? timeoutError(config) : fetchError(url);
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => undefined);
        if (!location) {
          throw new ScrapeError(
            'FETCH_FAILED',
            'The page redirected without saying where to, so it was not read.',
            502,
          );
        }
        if (hop === config.maxRedirects) {
          throw new ScrapeError(
            'FETCH_FAILED',
            `The page redirected more than ${config.maxRedirects} times, so it was not read. The site may be stuck in a redirect loop.`,
            502,
          );
        }
        current = new URL(location, url).toString();
        continue;
      }

      const declaredLength = Number(response.headers.get('content-length') ?? '0');
      if (Number.isFinite(declaredLength) && declaredLength > config.maxBodyBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new ScrapeError(
          'FETCH_FAILED',
          `The page is larger than the ${config.maxBodyBytes} byte limit, so it was not read. Raise the limit in the server code if you run PageGlean yourself.`,
          502,
        );
      }

      let bytes: Buffer;
      try {
        bytes = await readBodyWithLimit(response, config.maxBodyBytes);
      } catch (error) {
        if (error instanceof ScrapeError) throw error;
        throw signal.aborted ? timeoutError(config) : fetchError(url);
      }

      const keptHeaders: Record<string, string> = {};
      for (const name of KEPT_RESPONSE_HEADERS) {
        const value = response.headers.get(name);
        if (value) keptHeaders[name] = value;
      }
      return {
        status: response.status,
        finalUrl: url.toString(),
        contentType: response.headers.get('content-type') ?? '',
        bytes,
        headers: keptHeaders,
        ...(keptHeaders.etag ? { etag: keptHeaders.etag } : {}),
        ...(keptHeaders['last-modified']
          ? { lastModified: keptHeaders['last-modified'] }
          : {}),
      };
    } finally {
      await close();
    }
  }

  throw new ScrapeError('FETCH_FAILED', 'The page could not be fetched. Try again.', 502);
}

// The text form of the guarded fetch: the same fetch, with the body
// decoded in the charset the response declares (header first, then
// a meta charset, then UTF-8; see decode.ts).
export async function fetchGuarded(
  rawUrl: string,
  config: AppConfig,
  env: NodeJS.ProcessEnv = process.env,
  trace?: FetchTrace,
  controls: FetchControls = {},
): Promise<FetchedPage> {
  const fetched = await fetchGuardedBytes(rawUrl, config, env, trace, controls);
  return {
    status: fetched.status,
    finalUrl: fetched.finalUrl,
    contentType: fetched.contentType,
    body: decodeBody(fetched.bytes, fetched.contentType),
  };
}
