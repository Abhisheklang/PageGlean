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
  allowBenchmarkRange?: boolean;
  lookupFn?: LookupFn;
}

export interface ValidatedUrl {
  url: URL;
  // Every address the hostname resolved to at validation time, all of
  // them public. The fetcher connects only to addresses from this list,
  // so a later DNS answer cannot redirect the connection elsewhere.
  addresses: string[];
}

const MAX_URL_LENGTH = 8192;

// Names that always name the machine or the local network, whatever DNS
// says they resolve to.
function isInternalName(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.home.arpa') ||
    host === 'metadata.google.internal'
  );
}

const GENERIC_BLOCK_MESSAGE =
  'This URL points at a private or reserved network address, so it was not fetched. PageGlean fetches public web addresses only. If you run PageGlean yourself and need local addresses, set PAGEGLEAN_ALLOW_PRIVATE=1.';

// The caller always gets the same generic message. Which rule fired is
// recorded on the error for the server log, and nowhere else.
function blockedError(rule: string): ScrapeError {
  const error = new ScrapeError('BLOCKED_ADDRESS', GENERIC_BLOCK_MESSAGE);
  error.logFields = { rule, classification: 'not-globally-reachable' };
  return error;
}

// Checks that a URL may be fetched and resolves its hostname once,
// returning the URL together with the validated address set. Called once
// before the first fetch and again on every redirect hop. Blocked
// destinations get a generic message: the resolved address is never
// reported back, so the response cannot be used to probe what lives on a
// network.
export async function validateUrl(rawUrl: string, options: GuardOptions): Promise<ValidatedUrl> {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH) {
    throw new ScrapeError(
      'INVALID_URL',
      'The URL is empty or longer than 8192 characters. Send a shorter web address.',
    );
  }
  // Control characters, whitespace and backslashes are refused before
  // parsing. A URL parser silently repairs some of them, and two parsers
  // repairing the same string in different ways is how a checker ends up
  // approving one address while the fetcher visits another.
  if (/[\u0000-\u0020\u007f\\]/.test(rawUrl)) {
    throw new ScrapeError(
      'INVALID_URL',
      'The URL contains spaces, control characters or backslashes. Send the address exactly as it appears in a browser address bar.',
    );
  }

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

  if (url.username !== '' || url.password !== '') {
    throw new ScrapeError(
      'INVALID_URL',
      'URLs with a username or password in them are not scraped. Remove everything before the at sign and try again.',
    );
  }

  // A percent sign in the authority is refused. Different parsers decode
  // an encoded host differently, and the address that gets checked must
  // be the address that gets connected to, with no decoding step in
  // between for two components to disagree about.
  const authority = rawUrl.slice(rawUrl.indexOf('://') + 3).split(/[/?#]/, 1)[0] ?? '';
  if (authority.includes('%')) {
    throw new ScrapeError(
      'INVALID_URL',
      'The URL has a percent encoded host. Send the address in its plain written form.',
    );
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (hostname === '') {
    throw new ScrapeError('INVALID_URL', 'The URL has no host name. Send a full web address.');
  }

  // With the operator's private-address switch on, the destination policy
  // (ports, internal names, address ranges) is off entirely: that switch
  // exists for fetching local development servers, which live on local
  // names and high ports. The URL hygiene checks above it (scheme,
  // credentials in the URL, control characters, length) still apply.
  if (options.allowPrivate) return { url, addresses: [] };

  if (url.port !== '' && url.port !== '80' && url.port !== '443') {
    throw blockedError('port');
  }

  if (isInternalName(hostname)) {
    throw blockedError('internal-name');
  }

  // A single-label name (no dot, not an address) is refused. Resolving
  // one depends on the machine's DNS search domains, which can quietly
  // turn a short name into an internal host; a public web address always
  // has a dot. A trailing dot, by contrast, is kept exactly as the parser
  // produced it: that full name is what gets resolved, checked and
  // connected to.
  if (isIP(hostname) === 0 && !hostname.includes('.')) {
    throw new ScrapeError(
      'INVALID_URL',
      'The URL host is a single word with no domain. Send a full web address, for example https://example.com/page.',
    );
  }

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

  const policy = { allowBenchmarkRange: options.allowBenchmarkRange ?? false };
  if (addresses.some((address) => isBlockedAddress(address, policy))) {
    throw blockedError('address-classification');
  }

  return { url, addresses };
}

// Backwards compatible wrapper for callers that only need the parsed URL.
export async function assertFetchable(rawUrl: string, options: GuardOptions): Promise<URL> {
  const { url } = await validateUrl(rawUrl, options);
  return url;
}
