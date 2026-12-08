import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isBlockedAddress } from './ipRules.js';
import { ScrapeError } from './errors.js';

export type LookupFn = (hostname: string) => Promise<string[]>;

const defaultLookup: LookupFn = async (hostname) => {
  const answers = await lookup(hostname, { all: true, verbatim: true });
  return answers.map((answer) => answer.address);
};

export interface GuardOptions {
  allowPrivate: boolean;
  lookupFn?: LookupFn;
}

// Checks that a URL may be fetched: http or https only, and every address
// the hostname resolves to must be a public address. Returns the parsed URL.
// Called once before the first fetch and again on every redirect hop.
export async function assertFetchable(rawUrl: string, options: GuardOptions): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ScrapeError(
      'INVALID_URL',
      'That does not parse as a URL. Send a full web address, for example https://example.com/page.',
    );
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ScrapeError(
      'INVALID_URL',
      'Only http and https URLs can be scraped. Change the URL and try again.',
    );
  }

  if (options.allowPrivate) return url;

  const hostname = url.hostname.replace(/^\[|\]$/g, '');

  let addresses: string[];
  if (isIP(hostname)) {
    addresses = [hostname];
  } else {
    try {
      addresses = await (options.lookupFn ?? defaultLookup)(hostname);
    } catch {
      throw new ScrapeError(
        'FETCH_FAILED',
        `The hostname ${hostname} could not be resolved, so nothing was fetched. Check the URL for typos and try again.`,
        502,
      );
    }
  }

  if (addresses.length === 0) {
    throw new ScrapeError(
      'FETCH_FAILED',
      `The hostname ${hostname} returned no addresses, so nothing was fetched. Check the URL and try again.`,
      502,
    );
  }

  const blocked = addresses.find((address) => isBlockedAddress(address));
  if (blocked !== undefined) {
    throw new ScrapeError(
      'BLOCKED_ADDRESS',
      `This URL resolves to ${blocked}, a private or reserved network address, so it was not fetched. PageGlean fetches public web addresses only. If you run PageGlean yourself and need local addresses, set PAGEGLEAN_ALLOW_PRIVATE=1.`,
    );
  }

  return url;
}
