import { isIP } from 'node:net';
import { Agent, ProxyAgent, buildConnector, fetch as undiciFetch } from 'undici';
import type { LookupAddress } from 'node:dns';
import type { AppConfig } from '../config.js';
import { ScrapeError } from '../guard/errors.js';
import { validateUrl } from '../guard/checkUrl.js';

export interface FetchedPage {
  status: number;
  finalUrl: string;
  contentType: string;
  body: string;
}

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
async function readBodyWithLimit(response: Response, maxBodyBytes: number): Promise<string> {
  if (!response.body) return '';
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
  return new TextDecoder('utf-8', { fatal: false }).decode(
    Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))),
  );
}

// Fetches a URL by hand so every step stays visible: each hop goes through
// validation, the whole chain shares one deadline, direct connections use
// only the addresses validation approved, and the body is capped while it
// streams in. Error messages stay generic on purpose: the platform error
// underneath can name internal addresses and ports, and callers never see
// it.
export async function fetchGuarded(
  rawUrl: string,
  config: AppConfig,
  env: NodeJS.ProcessEnv = process.env,
  trace?: FetchTrace,
): Promise<FetchedPage> {
  const deadline = Date.now() + config.fetchTimeoutMs;
  let current = rawUrl;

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

    const proxy = dispatcherFor(url, env);
    const binding = proxy ? undefined : addresses.length > 0 ? bindingDispatcher(addresses) : undefined;
    const dispatcher = proxy ?? binding;
    // When a proxy is in play the proxy resolves the name itself, so
    // address binding cannot apply to that hop; the guard has validated
    // the addresses the local resolver returned for the name. Direct
    // connections always bind to the validated set. Only the per-request
    // binding dispatcher is closed afterwards; the proxy dispatcher is
    // cached and shared.

    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw timeoutError(config);
      const signal = AbortSignal.timeout(remaining);

      let response: Response;
      try {
        response = await undiciFetch(url, {
          method: 'GET',
          redirect: 'manual',
          signal,
          dispatcher,
          headers: {
            'user-agent': config.userAgent,
            accept: 'text/html, application/xhtml+xml, text/plain;q=0.9, */*;q=0.5',
            'accept-language': 'en',
          },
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

      let body: string;
      try {
        body = await readBodyWithLimit(response, config.maxBodyBytes);
      } catch (error) {
        if (error instanceof ScrapeError) throw error;
        throw signal.aborted ? timeoutError(config) : fetchError(url);
      }

      return {
        status: response.status,
        finalUrl: url.toString(),
        contentType: response.headers.get('content-type') ?? '',
        body,
      };
    } finally {
      if (binding) await binding.close().catch(() => undefined);
    }
  }

  throw new ScrapeError('FETCH_FAILED', 'The page could not be fetched. Try again.', 502);
}
