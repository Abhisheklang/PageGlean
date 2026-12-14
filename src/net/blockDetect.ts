// Block detection with named reasons. PageGlean does not try to get
// past bot walls, CAPTCHAs or geo fences; what it does is say plainly
// which wall it hit, so a caller can tell a rate limit (retry later)
// from a CAPTCHA (a human or their own tooling has to act) from a
// login wall (credentials the scrape does not have). Detection reads
// the status, a few response headers and well-known challenge wording
// in the body. Vendor names appear only as detection labels.

export type BlockReason =
  | 'rate-limited'
  | 'captcha-challenge'
  | 'bot-challenge'
  | 'login-required'
  | 'forbidden'
  | 'geo-blocked'
  | 'legal-blocked'
  | 'server-error';

export interface BlockReport {
  blocked: true;
  reason: BlockReason;
  // The challenge vendor the page named, when it named one. A label
  // for the caller's logs, never a claim about how to pass it.
  vendor: string | null;
  status: number;
  detail: string;
  retryable: boolean;
}

const CAPTCHA_MARKERS: Array<{ vendor: string; pattern: RegExp }> = [
  { vendor: 'reCAPTCHA', pattern: /recaptcha|g-recaptcha/i },
  { vendor: 'hCaptcha', pattern: /hcaptcha/i },
  { vendor: 'Turnstile', pattern: /turnstile|challenges\.cloudflare\.com/i },
  { vendor: 'Arkose', pattern: /arkoselabs|funcaptcha/i },
  { vendor: 'GeeTest', pattern: /geetest/i },
];

const CHALLENGE_WORDING =
  /verify (that )?you are (a )?human|are you a robot|prove you are human|complete the captcha|security check|checking your browser|just a moment|attention required|access denied|request blocked|bot detection|unusual traffic|automated (access|traffic|requests)/i;

const GEO_WORDING =
  /not available in your (country|region)|unavailable in your (country|region)|geo(graphically)?[ -]?blocked|blocked in your (country|region)/i;

export function detectBlock(args: {
  status: number;
  headers?: Record<string, string>;
  bodyText?: string;
  title?: string | null;
}): BlockReport | null {
  const { status } = args;
  const headers = args.headers ?? {};
  const body = `${args.title ?? ''}\n${(args.bodyText ?? '').slice(0, 200_000)}`;

  const captcha = CAPTCHA_MARKERS.find((marker) => marker.pattern.test(body));
  const challengeWording = CHALLENGE_WORDING.test(body);
  const cfMitigated = (headers['cf-mitigated'] ?? '').toLowerCase().includes('challenge');

  if (captcha && (status >= 400 || (challengeWording && body.length < 30_000))) {
    return {
      blocked: true,
      reason: 'captcha-challenge',
      vendor: captcha.vendor,
      status,
      detail: `The page answered with a ${captcha.vendor} CAPTCHA challenge. PageGlean does not solve CAPTCHAs; the markdown holds whatever the challenge page itself said.`,
      retryable: false,
    };
  }
  if (cfMitigated || (challengeWording && /cloudflare/i.test(body))) {
    return {
      blocked: true,
      reason: 'bot-challenge',
      vendor: 'Cloudflare',
      status,
      detail:
        'The page answered with a Cloudflare browser challenge. PageGlean does not run challenge solvers; retrying immediately usually meets the same wall.',
      retryable: false,
    };
  }
  if (status === 429) {
    return {
      blocked: true,
      reason: 'rate-limited',
      vendor: null,
      status,
      detail: 'The site answered 429 (too many requests). This is a rate limit, not a wall: waiting and retrying is the right move.',
      retryable: true,
    };
  }
  if (status === 401) {
    return {
      blocked: true,
      reason: 'login-required',
      vendor: null,
      status,
      detail: 'The page requires authentication (401). Caller cookies for this host can be sent with the scrape when the caller holds a session.',
      retryable: false,
    };
  }
  if (status === 451) {
    return {
      blocked: true,
      reason: 'legal-blocked',
      vendor: null,
      status,
      detail: 'The page is unavailable for legal reasons (451).',
      retryable: false,
    };
  }
  if (GEO_WORDING.test(body) && status >= 400) {
    return {
      blocked: true,
      reason: 'geo-blocked',
      vendor: null,
      status,
      detail: 'The page says it is not available in this region. A caller-supplied proxy in an allowed region is the caller-side answer.',
      retryable: false,
    };
  }
  if (challengeWording && status >= 400) {
    return {
      blocked: true,
      reason: 'bot-challenge',
      vendor: null,
      status,
      detail: 'The page answered with bot-check wording instead of content. PageGlean reports the wall; it does not try to pass it.',
      retryable: false,
    };
  }
  if (status === 403) {
    return {
      blocked: true,
      reason: 'forbidden',
      vendor: null,
      status,
      detail: 'The site refused the fetch with 403 and no challenge wording PageGlean recognises. The markdown holds the refusal page as served.',
      retryable: false,
    };
  }
  if (status >= 500) {
    return {
      blocked: true,
      reason: 'server-error',
      vendor: null,
      status,
      detail: `The site answered ${status}, a server-side error. Retrying with backoff is reasonable.`,
      retryable: true,
    };
  }
  return null;
}

// Retry-After in either of its forms, capped so a hostile or broken
// server cannot park a scrape for an hour.
export function retryAfterMs(headers: Record<string, string> | undefined, capMs: number): number | null {
  const raw = headers?.['retry-after'];
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, capMs);
  const when = Date.parse(raw);
  if (!Number.isNaN(when)) return Math.min(Math.max(0, when - Date.now()), capMs);
  return null;
}

export function backoffMs(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const grown = baseDelayMs * 2 ** Math.max(0, attempt - 1);
  const jitter = baseDelayMs > 0 ? Math.floor(Math.random() * Math.min(250, baseDelayMs)) : 0;
  return Math.min(grown + jitter, maxDelayMs);
}
