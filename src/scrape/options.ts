import { z } from 'zod';
import { ScrapeError } from '../guard/errors.js';

// Caller page controls and output shaping for one scrape. Everything in
// here is bounded data: header names come from an allowlist, cookies are
// scoped to the target host and path, selectors and scripts have size
// caps, and nothing credential-shaped is ever copied into a result, a
// warning or a log line. The service resolves presets and validates the
// cross-field rules (script injection needs its explicit opt-in, a
// token budget needs a mode) before any network contact happens.

export interface CookieInput {
  name: string;
  value: string;
  domain?: string;
  path?: string;
}

export interface WaitFor {
  selector?: string;
  text?: string;
  timeoutMs?: number;
}

export interface ScriptInjection {
  code: string;
  timeoutMs?: number;
}

export interface Viewport {
  width: number;
  height: number;
  deviceScaleFactor?: number;
  isMobile?: boolean;
}

export interface MarkdownStyle {
  headingStyle?: 'atx' | 'setext';
  bulletListMarker?: '-' | '*' | '+';
  codeBlockStyle?: 'fenced' | 'indented';
  emDelimiter?: '*' | '_';
  strongDelimiter?: '**' | '__';
  linkStyle?: 'inlined' | 'referenced';
}

export interface Retention {
  links?: 'keep' | 'text' | 'remove';
  images?: 'keep' | 'alt' | 'remove';
}

export interface Chunking {
  maxChars?: number;
  maxTokens?: number;
  overlapChars?: number;
  overlapTokens?: number;
  strategy?: 'heading' | 'structured' | 'fixed';
}

export interface TokenBudget {
  maxTokens: number;
  mode?: 'truncate' | 'reject';
}

export type OutputFormat =
  | 'markdown'
  | 'citations'
  | 'frontmatter'
  | 'plain'
  | 'csv'
  | 'xml'
  | 'warc';

export interface OutputOptions {
  format?: OutputFormat;
  fitMarkdown?: boolean;
  chunking?: Chunking | boolean;
  tokenBudget?: TokenBudget;
  retention?: Retention;
  markdownStyle?: MarkdownStyle;
}

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryOnStatus?: number[];
  retryOnBlock?: boolean;
}

export interface CaptchaHook {
  // The caller's own endpoint, notified when a CAPTCHA-style block is
  // detected. PageGlean does not solve CAPTCHAs and ships no solver
  // integration; the hook is a notification the caller can act on with
  // their own key and their own tooling. The key is sent only to that
  // endpoint, as a bearer token, and is never stored or logged.
  webhookUrl: string;
  callerKey?: string;
}

export interface CacheOptions {
  mode?: 'default' | 'bypass' | 'serve' | 'freshness';
  maxAgeSeconds?: number;
}

export type ScrapePreset = 'reader' | 'index' | 'research' | 'agent';

export interface PageControls {
  headers?: Record<string, string>;
  cookies?: CookieInput[];
  userAgent?: string;
  referer?: string;
  targetSelectors?: string[];
  removeSelectors?: string[];
  excludedTags?: string[];
  waitFor?: WaitFor;
  viewport?: Viewport;
  locale?: string;
  timezoneId?: string;
  script?: ScriptInjection;
  allowScriptInjection?: boolean;
  includeIframes?: boolean;
  includeShadowDom?: boolean;
  preset?: ScrapePreset;
  output?: OutputOptions;
  retry?: RetryOptions;
  proxies?: string[];
  captchaHook?: CaptchaHook;
  cache?: CacheOptions;
}

// Header names a caller may set. Common content-negotiation and
// language headers, plus x- prefixed custom headers. Credential and
// hop-by-hop headers are refused outright: authorization and cookie
// have their own scoped paths (cookies) or no path at all, and host,
// connection and proxy headers would let a caller steer the guarded
// fetch somewhere the guard did not approve.
const ALLOWED_HEADERS = new Set([
  'accept',
  'accept-language',
  'accept-charset',
  'cache-control',
  'pragma',
  'dnt',
  'if-modified-since',
  'if-none-match',
  'x-requested-with',
]);
const REFUSED_HEADERS = new Set([
  'authorization',
  'cookie',
  'host',
  'connection',
  'content-length',
  'content-type',
  'transfer-encoding',
  'proxy-authorization',
  'proxy-connection',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
]);

function cleanHeaderValue(name: string, value: string): string {
  if (/[\r\n\0]/.test(value) || value.length > 2048) {
    throw new ScrapeError(
      'INVALID_REQUEST',
      `The ${name} header value is not usable. Header values cannot contain line breaks and can be at most 2048 characters.`,
    );
  }
  return value;
}

// Validates caller headers and returns them lower-cased. user-agent and
// referer inside the map are folded into their dedicated fields by the
// caller of this function, so there is one path for each.
export function validateHeaders(headers: Record<string, string>): {
  headers: Record<string, string>;
  userAgent?: string;
  referer?: string;
} {
  const entries = Object.entries(headers);
  if (entries.length > 32) {
    throw new ScrapeError('INVALID_REQUEST', 'A scrape takes at most 32 custom headers.');
  }
  const out: Record<string, string> = {};
  let userAgent: string | undefined;
  let referer: string | undefined;
  for (const [rawName, rawValue] of entries) {
    const name = rawName.trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(name)) {
      throw new ScrapeError('INVALID_REQUEST', `The header name "${rawName}" is not a valid header name.`);
    }
    const value = cleanHeaderValue(name, String(rawValue));
    if (name === 'user-agent') {
      userAgent = value;
      continue;
    }
    if (name === 'referer' || name === 'referrer') {
      referer = value;
      continue;
    }
    if (REFUSED_HEADERS.has(name) || name.startsWith('sec-') || name.startsWith('proxy-')) {
      throw new ScrapeError(
        'INVALID_REQUEST',
        `The ${name} header cannot be set by a caller. Credential, host and proxy headers stay under the server's control; cookies have their own field.`,
      );
    }
    if (!ALLOWED_HEADERS.has(name) && !name.startsWith('x-')) {
      throw new ScrapeError(
        'INVALID_REQUEST',
        `The ${name} header is not on the allowlist. Allowed headers are accept, accept-language, accept-charset, cache-control, pragma, dnt, if-modified-since, if-none-match and x- prefixed custom headers.`,
      );
    }
    out[name] = value;
  }
  return { headers: out, userAgent, referer };
}

export function validateUserAgent(value: string): string {
  if (/[\r\n\0]/.test(value) || value.length === 0 || value.length > 512) {
    throw new ScrapeError(
      'INVALID_REQUEST',
      'The userAgent value is not usable. It can be at most 512 characters and cannot contain line breaks.',
    );
  }
  return value;
}

export function validateReferer(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ScrapeError('INVALID_REQUEST', 'The referer value does not parse as a URL. Send a full web address.');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new ScrapeError(
      'INVALID_REQUEST',
      'The referer must be an http or https address with no username or password in it.',
    );
  }
  return url.toString();
}

// Cookies are scoped before they travel: a cookie with no domain goes
// only to the target host, a cookie naming a domain goes only to that
// domain and its subdomains, and the path must prefix the request
// path. A cookie scoped to some other site is dropped with a warning
// rather than sent, so one scrape cannot plant credentials on a host
// the caller did not name as the target.
export function scopeCookies(
  cookies: CookieInput[],
  target: URL,
): { cookies: Required<CookieInput>[]; warnings: string[] } {
  if (cookies.length > 32) {
    throw new ScrapeError('INVALID_REQUEST', 'A scrape takes at most 32 cookies.');
  }
  const warnings: string[] = [];
  const scoped: Required<CookieInput>[] = [];
  for (const cookie of cookies) {
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(cookie.name) || cookie.name.length > 128) {
      throw new ScrapeError('INVALID_REQUEST', 'A cookie name is not usable. Cookie names follow the usual token characters and can be at most 128 characters.');
    }
    if (/[\r\n\0;]/.test(cookie.value) || cookie.value.length > 4096) {
      throw new ScrapeError('INVALID_REQUEST', `The value of cookie ${cookie.name} is not usable. Cookie values cannot contain semicolons or line breaks and can be at most 4096 characters.`);
    }
    const domain = (cookie.domain ?? target.hostname).replace(/^\./, '').toLowerCase();
    const host = target.hostname.toLowerCase();
    if (host !== domain && !host.endsWith(`.${domain}`)) {
      warnings.push(
        `The cookie ${cookie.name} is scoped to ${domain}, which does not cover the target host, so it was not sent.`,
      );
      continue;
    }
    const path = cookie.path ?? '/';
    if (!path.startsWith('/') || /[\r\n\0;]/.test(path) || path.length > 512) {
      throw new ScrapeError('INVALID_REQUEST', `The path of cookie ${cookie.name} is not usable. Cookie paths start with a slash.`);
    }
    scoped.push({ name: cookie.name, value: cookie.value, domain, path });
  }
  return { cookies: scoped, warnings };
}

// The Cookie header for one hop: only cookies whose domain covers the
// hop host and whose path prefixes the hop path. Redirects to another
// host therefore drop the target's cookies instead of carrying them
// along.
export function cookieHeaderFor(cookies: Required<CookieInput>[], url: URL): string | undefined {
  const host = url.hostname.toLowerCase();
  const pairs = cookies
    .filter(
      (cookie) =>
        (host === cookie.domain || host.endsWith(`.${cookie.domain}`)) &&
        url.pathname.startsWith(cookie.path),
    )
    .map((cookie) => `${cookie.name}=${cookie.value}`);
  return pairs.length > 0 ? pairs.join('; ') : undefined;
}

export function validateSelectors(selectors: string[] | undefined, field: string): string[] {
  if (!selectors) return [];
  if (selectors.length > 16) {
    throw new ScrapeError('INVALID_REQUEST', `A scrape takes at most 16 ${field} selectors.`);
  }
  for (const selector of selectors) {
    if (selector.trim().length === 0 || selector.length > 500 || /[\0]/.test(selector)) {
      throw new ScrapeError(
        'INVALID_REQUEST',
        `A ${field} selector is empty or longer than 500 characters. Shorten it.`,
      );
    }
  }
  return selectors;
}

export function validateExcludedTags(tags: string[] | undefined): string[] {
  if (!tags) return [];
  if (tags.length > 32) {
    throw new ScrapeError('INVALID_REQUEST', 'A scrape takes at most 32 excluded tags.');
  }
  const out: string[] = [];
  for (const tag of tags) {
    const name = tag.trim().toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(name)) {
      throw new ScrapeError('INVALID_REQUEST', `"${tag}" is not a tag name. Send plain tag names like table or aside.`);
    }
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

export function validateLocale(locale: string): string {
  if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(locale) || locale.length > 35) {
    throw new ScrapeError('INVALID_REQUEST', 'The locale value is not a language tag like en, en-GB or de-DE.');
  }
  return locale;
}

export function validateTimezone(timezoneId: string): string {
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezoneId });
  } catch {
    throw new ScrapeError(
      'INVALID_REQUEST',
      'The timezoneId value is not an IANA time zone name like Europe/London or Asia/Kolkata.',
    );
  }
  return timezoneId;
}

export const MAX_SCRIPT_CHARS = 8000;
export const MAX_SCRIPT_TIMEOUT_MS = 5000;

// Script injection is the one control that runs caller code, so it is
// fenced three ways: the caller must set allowScriptInjection on the
// same request (a script arriving without it is refused, never run),
// the code is capped in size and run time, and it runs only inside
// the rendered page, where the browser's own address guard still
// applies to every request it makes. The audit log records the host,
// the length and a hash of the code, never the code itself.
export function validateScript(controls: PageControls): ScriptInjection | undefined {
  if (!controls.script) return undefined;
  if (controls.allowScriptInjection !== true) {
    throw new ScrapeError(
      'INVALID_REQUEST',
      'A script was sent without allowScriptInjection. Script injection is opt-in per request: set allowScriptInjection to true on the same request, or remove the script.',
    );
  }
  const code = controls.script.code;
  if (typeof code !== 'string' || code.trim().length === 0 || code.length > MAX_SCRIPT_CHARS) {
    throw new ScrapeError(
      'INVALID_REQUEST',
      `The script is empty or longer than ${MAX_SCRIPT_CHARS} characters. Shorten it.`,
    );
  }
  const timeoutMs = controls.script.timeoutMs ?? 2000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > MAX_SCRIPT_TIMEOUT_MS) {
    throw new ScrapeError(
      'INVALID_REQUEST',
      `The script timeoutMs must be a whole number between 50 and ${MAX_SCRIPT_TIMEOUT_MS}.`,
    );
  }
  return { code, timeoutMs };
}

export function validateProxies(proxies: string[] | undefined): string[] {
  if (!proxies) return [];
  if (proxies.length > 5) {
    throw new ScrapeError('INVALID_REQUEST', 'A scrape takes at most 5 caller-supplied proxies, tried in rounds.');
  }
  for (const proxy of proxies) {
    let url: URL;
    try {
      url = new URL(proxy);
    } catch {
      throw new ScrapeError('INVALID_REQUEST', 'A proxy value does not parse as a URL. Send proxies like http://proxy.example.com:8080.');
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) {
      throw new ScrapeError('INVALID_REQUEST', 'Proxies must be http or https addresses with a host name.');
    }
    if (url.pathname !== '/' && url.pathname !== '') {
      throw new ScrapeError('INVALID_REQUEST', 'A proxy address cannot carry a path. Send just the scheme, host and port.');
    }
  }
  return proxies;
}

// Named bundles of output options. A preset only fills fields the
// caller left unset; anything set explicitly on the request wins, so
// a preset is a starting point, not a mode that fights the caller.
export function applyPreset(controls: PageControls): PageControls {
  if (!controls.preset) return controls;
  const presets: Record<ScrapePreset, OutputOptions> = {
    reader: { format: 'frontmatter', fitMarkdown: true },
    index: { format: 'plain', chunking: { strategy: 'heading', maxTokens: 512, overlapTokens: 64 } },
    research: {
      format: 'citations',
      fitMarkdown: true,
      chunking: { strategy: 'heading', maxTokens: 1000, overlapTokens: 100 },
    },
    agent: {
      fitMarkdown: true,
      chunking: { strategy: 'structured', maxTokens: 800, overlapTokens: 80 },
      tokenBudget: { maxTokens: 4000, mode: 'truncate' },
      retention: { links: 'text', images: 'alt' },
    },
  };
  const base = presets[controls.preset];
  if (!base) {
    throw new ScrapeError(
      'INVALID_REQUEST',
      `The preset "${String(controls.preset)}" is not one of the four presets. Use reader, index, research or agent, or leave preset out.`,
    );
  }
  const output: OutputOptions = { ...base, ...(controls.output ?? {}) };
  if (base.retention && controls.output?.retention) {
    output.retention = { ...base.retention, ...controls.output.retention };
  }
  return { ...controls, output };
}

// The request-body shape for these controls, shared by the scrape
// route. Strict objects throughout, like the rest of the API: an
// unknown field is refused rather than trimmed.
const selectorList = z.array(z.string().min(1).max(500)).max(16);
export const pageControlsSchema = {
  headers: z.record(z.string().max(128), z.string().max(2048)).optional(),
  cookies: z
    .array(
      z
        .object({
          name: z.string().min(1).max(128),
          value: z.string().max(4096),
          domain: z.string().max(253).optional(),
          path: z.string().max(512).optional(),
        })
        .strict(),
    )
    .max(32)
    .optional(),
  userAgent: z.string().min(1).max(512).optional(),
  referer: z.string().min(1).max(4096).optional(),
  targetSelectors: selectorList.optional(),
  removeSelectors: selectorList.optional(),
  excludedTags: z.array(z.string().min(1).max(64)).max(32).optional(),
  waitFor: z
    .object({
      selector: z.string().min(1).max(500).optional(),
      text: z.string().min(1).max(500).optional(),
      timeoutMs: z.number().int().min(0).max(30_000).optional(),
    })
    .strict()
    .optional(),
  viewport: z
    .object({
      width: z.number().int().min(200).max(3840),
      height: z.number().int().min(200).max(3840),
      deviceScaleFactor: z.number().min(0.5).max(4).optional(),
      isMobile: z.boolean().optional(),
    })
    .strict()
    .optional(),
  locale: z.string().min(2).max(35).optional(),
  timezoneId: z.string().min(1).max(64).optional(),
  script: z
    .object({
      code: z.string().min(1).max(MAX_SCRIPT_CHARS),
      timeoutMs: z.number().int().min(50).max(MAX_SCRIPT_TIMEOUT_MS).optional(),
    })
    .strict()
    .optional(),
  allowScriptInjection: z.boolean().optional(),
  includeIframes: z.boolean().optional(),
  includeShadowDom: z.boolean().optional(),
  preset: z.enum(['reader', 'index', 'research', 'agent']).optional(),
  output: z
    .object({
      format: z
        .enum(['markdown', 'citations', 'frontmatter', 'plain', 'csv', 'xml', 'warc'])
        .optional(),
      fitMarkdown: z.boolean().optional(),
      chunking: z
        .union([
          z.boolean(),
          z
            .object({
              maxChars: z.number().int().min(100).max(200_000).optional(),
              maxTokens: z.number().int().min(25).max(50_000).optional(),
              overlapChars: z.number().int().min(0).max(50_000).optional(),
              overlapTokens: z.number().int().min(0).max(12_500).optional(),
              strategy: z.enum(['heading', 'structured', 'fixed']).optional(),
            })
            .strict(),
        ])
        .optional(),
      tokenBudget: z
        .object({
          maxTokens: z.number().int().min(1).max(1_000_000),
          mode: z.enum(['truncate', 'reject']).optional(),
        })
        .strict()
        .optional(),
      retention: z
        .object({
          links: z.enum(['keep', 'text', 'remove']).optional(),
          images: z.enum(['keep', 'alt', 'remove']).optional(),
        })
        .strict()
        .optional(),
      markdownStyle: z
        .object({
          headingStyle: z.enum(['atx', 'setext']).optional(),
          bulletListMarker: z.enum(['-', '*', '+']).optional(),
          codeBlockStyle: z.enum(['fenced', 'indented']).optional(),
          emDelimiter: z.enum(['*', '_']).optional(),
          strongDelimiter: z.enum(['**', '__']).optional(),
          linkStyle: z.enum(['inlined', 'referenced']).optional(),
        })
        .strict()
        .optional(),
    })
    .strict()
    .optional(),
  retry: z
    .object({
      maxAttempts: z.number().int().min(1).max(5).optional(),
      baseDelayMs: z.number().int().min(0).max(10_000).optional(),
      maxDelayMs: z.number().int().min(0).max(30_000).optional(),
      retryOnStatus: z.array(z.number().int().min(100).max(599)).max(16).optional(),
      retryOnBlock: z.boolean().optional(),
    })
    .strict()
    .optional(),
  proxies: z.array(z.string().min(1).max(2048)).max(5).optional(),
  captchaHook: z
    .object({
      webhookUrl: z.string().min(1).max(4096),
      callerKey: z.string().min(1).max(1024).optional(),
    })
    .strict()
    .optional(),
  cache: z
    .object({
      mode: z.enum(['default', 'bypass', 'serve', 'freshness']).optional(),
      maxAgeSeconds: z.number().int().min(0).max(86_400).optional(),
    })
    .strict()
    .optional(),
};
