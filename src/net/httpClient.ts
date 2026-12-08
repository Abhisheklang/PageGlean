import { fetch, ProxyAgent, type Dispatcher } from 'undici';
import type { AppConfig } from '../config.js';
import { assertFetchable } from '../guard/checkUrl.js';
import { ScrapeError } from '../guard/errors.js';

const dispatcherCache = new Map<string, Dispatcher>();

function matchesNoProxy(hostname: string, env: NodeJS.ProcessEnv): boolean {
  const list = (env.NO_PROXY ?? env.no_proxy ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  const host = hostname.toLowerCase();
  return list.some((entry) => {
    if (entry === '*') return true;
    const bare = entry.replace(/^\[|\]$/g, '').split(':')[0] ?? entry;
    return host === bare || host.endsWith(`.${bare.replace(/^\./, '')}`);
  });
}

// Picks the dispatcher for one request. Public hosts go through the proxy
// named in the environment when one is set; hosts in NO_PROXY, and all
// hosts when no proxy is set, are reached directly.
export function dispatcherFor(url: URL, env: NodeJS.ProcessEnv = process.env): Dispatcher | undefined {
  if (matchesNoProxy(url.hostname, env)) return undefined;
  const proxyUrl =
    url.protocol === 'https:'
      ? (env.HTTPS_PROXY ?? env.https_proxy)
      : (env.HTTP_PROXY ?? env.http_proxy);
  if (!proxyUrl) return undefined;
  let dispatcher = dispatcherCache.get(proxyUrl);
  if (!dispatcher) {
    dispatcher = new ProxyAgent(proxyUrl);
    dispatcherCache.set(proxyUrl, dispatcher);
  }
  return dispatcher;
}

export interface FetchedPage {
  status: number;
  finalUrl: string;
  body: string;
  contentType: string;
}

// Fetches a URL with the address guard applied to the starting URL and to
// every redirect hop. Redirects are followed by hand for that reason.
export async function fetchGuarded(
  rawUrl: string,
  config: AppConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<FetchedPage> {
  let current = rawUrl;

  for (let hop = 0; hop <= config.maxRedirects; hop++) {
    const url = await assertFetchable(current, { allowPrivate: config.allowPrivateAddresses });

    let response;
    try {
      response = await fetch(url, {
        method: 'GET',
        redirect: 'manual',
        dispatcher: dispatcherFor(url, env),
        signal: AbortSignal.timeout(config.fetchTimeoutMs),
        headers: {
          'user-agent': config.userAgent,
          accept: 'text/html,application/xhtml+xml',
          'accept-language': 'en',
        },
      });
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new ScrapeError('FETCH_FAILED', `The page at ${url.hostname} could not be fetched (${detail}). Check that the site is up and try again.`, 502);
    }

    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel().catch(() => undefined);
      if (hop === config.maxRedirects) {
        throw new ScrapeError(
          'FETCH_FAILED',
          `The page redirected more than ${config.maxRedirects} times, so it was not fetched. Open the URL in a browser to see where it leads.`,
          502,
        );
      }
      current = new URL(location, url).toString();
      continue;
    }

    const declaredLength = Number(response.headers.get('content-length') ?? '0');
    if (declaredLength > config.maxBodyBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new ScrapeError(
        'FETCH_FAILED',
        `The page is larger than the ${config.maxBodyBytes} byte limit, so it was not read. Raise the limit in the server code if you need pages this size.`,
        502,
      );
    }

    const body = await response.text();
    if (body.length > config.maxBodyBytes) {
      throw new ScrapeError(
        'FETCH_FAILED',
        `The page is larger than the ${config.maxBodyBytes} byte limit, so it was not read. Raise the limit in the server code if you need pages this size.`,
        502,
      );
    }

    return {
      status: response.status,
      finalUrl: url.toString(),
      body,
      contentType: response.headers.get('content-type') ?? '',
    };
  }

  // Unreachable: the loop either returns or throws. Kept so the function
  // has a definite end for the type checker.
  throw new ScrapeError('FETCH_FAILED', 'The page could not be fetched. Try again.', 502);
}
