import { ScrapeError } from '../guard/errors.js';

// Search providers with API keys: Brave, Tavily and Exa, in the
// shapes their public APIs document. A key comes from the operator's
// environment or from the caller for one request; either way it is
// sent only to that provider's own endpoint (or an operator-set base
// URL override), never logged and never returned.
//
//   PAGEGLEAN_BRAVE_API_KEY    PAGEGLEAN_BRAVE_BASE_URL (optional)
//   PAGEGLEAN_TAVILY_API_KEY   PAGEGLEAN_TAVILY_BASE_URL (optional)
//   PAGEGLEAN_EXA_API_KEY      PAGEGLEAN_EXA_BASE_URL (optional)
//
// The base URL overrides exist for operators fronting a provider
// with their own gateway, and for tests. They are operator settings:
// a caller key cannot choose the address it is sent to.

export type SearchProviderName = 'bing' | 'brave' | 'tavily' | 'exa';
export type SearchMode = 'web' | 'news' | 'images';

export interface SearchHit {
  url: string;
  title: string;
  snippet?: string;
  // The site's favicon address, derived from the result host when
  // the provider does not supply one.
  favicon?: string;
  publishedAt?: string;
  // For image results: the image itself. url stays the page the
  // image was found on when the provider names one.
  imageUrl?: string;
  thumbnailUrl?: string;
  source?: string;
}

export interface ProviderQuery {
  query: string;
  limit: number;
  mode: SearchMode;
  site?: string;
  excludeSites?: string[];
  language?: string;
  country?: string;
  dateFrom?: string;
  dateTo?: string;
  freshness?: 'day' | 'week' | 'month' | 'year';
}

type ProviderFetchFn = (url: string, init: Record<string, unknown>) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}>;

const MAX_RESPONSE_CHARS = 8 * 1024 * 1024;

const PROVIDER_ENV: Record<Exclude<SearchProviderName, 'bing'>, { key: string; base: string; defaultBase: string; label: string }> = {
  brave: {
    key: 'PAGEGLEAN_BRAVE_API_KEY',
    base: 'PAGEGLEAN_BRAVE_BASE_URL',
    defaultBase: 'https://api.search.brave.com',
    label: 'Brave',
  },
  tavily: {
    key: 'PAGEGLEAN_TAVILY_API_KEY',
    base: 'PAGEGLEAN_TAVILY_BASE_URL',
    defaultBase: 'https://api.tavily.com',
    label: 'Tavily',
  },
  exa: {
    key: 'PAGEGLEAN_EXA_API_KEY',
    base: 'PAGEGLEAN_EXA_BASE_URL',
    defaultBase: 'https://api.exa.ai',
    label: 'Exa',
  },
};

export function providerLabel(provider: SearchProviderName): string {
  return provider === 'bing' ? 'Bing' : PROVIDER_ENV[provider].label;
}

export function operatorKeyFor(
  provider: Exclude<SearchProviderName, 'bing'>,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const entry = PROVIDER_ENV[provider];
  if (!entry) {
    throw new ScrapeError(
      'INVALID_REQUEST',
      `The provider "${String(provider)}" is not a search provider. Use auto, bing, brave, tavily or exa.`,
    );
  }
  const key = env[entry.key]?.trim();
  return key ? key : null;
}

export function configuredProviders(env: NodeJS.ProcessEnv = process.env): SearchProviderName[] {
  const names: SearchProviderName[] = [];
  for (const provider of ['brave', 'tavily', 'exa'] as const) {
    if (operatorKeyFor(provider, env)) names.push(provider);
  }
  return names;
}

export function faviconFor(rawUrl: string): string | undefined {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return `${url.origin}/favicon.ico`;
  } catch {
    return undefined;
  }
}

function withFavicon(hit: SearchHit): SearchHit {
  return hit.favicon ? hit : { ...hit, favicon: faviconFor(hit.url) };
}

async function providerJson(
  label: string,
  url: string,
  init: Record<string, unknown>,
  fetchFn: ProviderFetchFn,
): Promise<Record<string, unknown>> {
  let status: number;
  let text: string;
  try {
    const response = await fetchFn(url, { ...init, signal: AbortSignal.timeout(30_000) });
    status = response.status;
    text = await response.text();
  } catch {
    throw new ScrapeError('SEARCH_UNAVAILABLE', `The ${label} search provider could not be reached, so no search was run.`, 502);
  }
  if (text.length > MAX_RESPONSE_CHARS) {
    throw new ScrapeError('SEARCH_UNAVAILABLE', `The ${label} search provider answered with more data than PageGlean will read.`, 502);
  }
  if (status === 401 || status === 403) {
    throw new ScrapeError(
      'SEARCH_PROVIDER_KEY_REJECTED',
      `The ${label} search provider refused the API key (status ${status}). Check the key and try again.`,
      502,
    );
  }
  if (status < 200 || status >= 300) {
    throw new ScrapeError('SEARCH_UNAVAILABLE', `The ${label} search provider answered with status ${status}, so no search was run.`, 502);
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
  } catch {
    // Falls through to the plain error below.
  }
  throw new ScrapeError('SEARCH_UNAVAILABLE', `The ${label} search provider did not answer with JSON, so no search was run.`, 502);
}

function asArray(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is Record<string, unknown> => item !== null && typeof item === 'object',
  );
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

// The query with site operators folded in, for providers that read
// operators from the query text. Operators the caller already wrote
// (site:, intitle:, filetype:, quoted phrases, minus terms) pass
// through untouched in every provider: the query is never rewritten
// beyond these additions.
export function queryWithSiteOperators(query: ProviderQuery): string {
  let out = query.query;
  if (query.site && !/(^|\s)site:/i.test(out)) out = `${out} site:${query.site}`;
  for (const site of query.excludeSites ?? []) {
    out = `${out} -site:${site}`;
  }
  return out;
}

async function braveSearch(
  query: ProviderQuery,
  apiKey: string,
  baseUrl: string,
  fetchFn: ProviderFetchFn,
): Promise<SearchHit[]> {
  const path =
    query.mode === 'news'
      ? '/res/v1/news/search'
      : query.mode === 'images'
        ? '/res/v1/images/search'
        : '/res/v1/web/search';
  const params = new URLSearchParams({
    q: queryWithSiteOperators(query),
    count: String(Math.min(query.limit, 20)),
  });
  if (query.country) params.set('country', query.country.toUpperCase());
  if (query.language) params.set('search_lang', query.language);
  const freshness =
    query.freshness === 'day'
      ? 'pd'
      : query.freshness === 'week'
        ? 'pw'
        : query.freshness === 'month'
          ? 'pm'
          : query.freshness === 'year'
            ? 'py'
            : query.dateFrom && query.dateTo
              ? `${query.dateFrom}to${query.dateTo}`
              : undefined;
  if (freshness && query.mode !== 'images') params.set('freshness', freshness);
  const body = await providerJson(
    'Brave',
    `${baseUrl}${path}?${params.toString()}`,
    { method: 'GET', headers: { accept: 'application/json', 'x-subscription-token': apiKey } },
    fetchFn,
  );
  if (query.mode === 'images') {
    return asArray(body.results).flatMap((item) => {
      const pageUrl = asString(item.url);
      const properties = (item.properties ?? {}) as Record<string, unknown>;
      const imageUrl = asString(properties.url);
      const thumbnail = (item.thumbnail ?? {}) as Record<string, unknown>;
      if (!pageUrl && !imageUrl) return [];
      return [
        withFavicon({
          url: pageUrl ?? (imageUrl as string),
          title: asString(item.title) ?? '',
          ...(imageUrl ? { imageUrl } : {}),
          ...(asString(thumbnail.src) ? { thumbnailUrl: asString(thumbnail.src) } : {}),
          ...(asString(item.source) ? { source: asString(item.source) } : {}),
        }),
      ];
    });
  }
  const section = query.mode === 'news' ? body.results : (body.web as Record<string, unknown> | undefined)?.results;
  return asArray(section).flatMap((item) => {
    const url = asString(item.url);
    if (!url) return [];
    const meta = (item.meta_url ?? {}) as Record<string, unknown>;
    return [
      withFavicon({
        url,
        title: asString(item.title) ?? '',
        ...(asString(item.description) ? { snippet: asString(item.description) } : {}),
        ...(asString(meta.favicon) ? { favicon: asString(meta.favicon) } : {}),
        ...(asString(item.age) ?? asString(item.page_age)
          ? { publishedAt: asString(item.age) ?? asString(item.page_age) }
          : {}),
      }),
    ];
  });
}

async function tavilySearch(
  query: ProviderQuery,
  apiKey: string,
  baseUrl: string,
  fetchFn: ProviderFetchFn,
): Promise<SearchHit[]> {
  const payload: Record<string, unknown> = {
    query: query.query,
    max_results: Math.min(query.limit, 20),
    topic: query.mode === 'news' ? 'news' : 'general',
    include_favicon: true,
  };
  if (query.mode === 'images') payload.include_images = true;
  if (query.site) payload.include_domains = [query.site];
  if (query.excludeSites && query.excludeSites.length > 0) payload.exclude_domains = query.excludeSites;
  if (query.country) payload.country = query.country.toLowerCase();
  if (query.freshness) payload.time_range = query.freshness;
  if (query.dateFrom) payload.start_date = query.dateFrom;
  if (query.dateTo) payload.end_date = query.dateTo;
  const body = await providerJson(
    'Tavily',
    `${baseUrl}/search`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(payload),
    },
    fetchFn,
  );
  if (query.mode === 'images') {
    const images = Array.isArray(body.images) ? body.images : [];
    return images.flatMap((image) => {
      if (typeof image === 'string') return [{ url: image, title: '', imageUrl: image }];
      if (image && typeof image === 'object') {
        const record = image as Record<string, unknown>;
        const url = asString(record.url);
        if (!url) return [];
        return [
          {
            url,
            title: asString(record.description) ?? '',
            imageUrl: url,
            ...(asString(record.description) ? { snippet: asString(record.description) } : {}),
          },
        ];
      }
      return [];
    });
  }
  return asArray(body.results).flatMap((item) => {
    const url = asString(item.url);
    if (!url) return [];
    return [
      withFavicon({
        url,
        title: asString(item.title) ?? '',
        ...(asString(item.content) ? { snippet: asString(item.content) } : {}),
        ...(asString(item.favicon) ? { favicon: asString(item.favicon) } : {}),
        ...(asString(item.published_date) ? { publishedAt: asString(item.published_date) } : {}),
      }),
    ];
  });
}

async function exaSearch(
  query: ProviderQuery,
  apiKey: string,
  baseUrl: string,
  fetchFn: ProviderFetchFn,
): Promise<SearchHit[]> {
  if (query.mode === 'images') {
    throw new ScrapeError(
      'SEARCH_MODE_UNSUPPORTED',
      'The Exa provider has no image search, so an images search cannot run on it. Use provider brave or tavily, or the default Bing source, for images.',
      400,
    );
  }
  const payload: Record<string, unknown> = {
    query: query.query,
    numResults: Math.min(query.limit, 50),
    type: 'auto',
    contents: { highlights: true },
  };
  if (query.mode === 'news') payload.category = 'news';
  if (query.site) payload.includeDomains = [query.site];
  if (query.excludeSites && query.excludeSites.length > 0) payload.excludeDomains = query.excludeSites;
  if (query.dateFrom) payload.startPublishedDate = `${query.dateFrom}T00:00:00.000Z`;
  if (query.dateTo) payload.endPublishedDate = `${query.dateTo}T23:59:59.999Z`;
  if (query.freshness && !query.dateFrom) {
    const days = { day: 1, week: 7, month: 30, year: 365 }[query.freshness];
    payload.startPublishedDate = new Date(Date.now() - days * 86_400_000).toISOString();
  }
  const body = await providerJson(
    'Exa',
    `${baseUrl}/search`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify(payload),
    },
    fetchFn,
  );
  return asArray(body.results).flatMap((item) => {
    const url = asString(item.url);
    if (!url) return [];
    const highlights = Array.isArray(item.highlights)
      ? item.highlights.filter((entry): entry is string => typeof entry === 'string')
      : [];
    return [
      withFavicon({
        url,
        title: asString(item.title) ?? '',
        ...(highlights.length > 0 ? { snippet: highlights.join(' ') } : {}),
        ...(asString(item.favicon) ? { favicon: asString(item.favicon) } : {}),
        ...(asString(item.publishedDate) ? { publishedAt: asString(item.publishedDate) } : {}),
        ...(asString(item.image) ? { imageUrl: asString(item.image) } : {}),
      }),
    ];
  });
}

// Runs one provider search. The key resolution (caller key first,
// then the operator's) and the not-configured error live in the
// search service; this function assumes a key exists.
export async function searchWithProvider(
  provider: Exclude<SearchProviderName, 'bing'>,
  query: ProviderQuery,
  apiKey: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: ProviderFetchFn = fetch as unknown as ProviderFetchFn,
): Promise<SearchHit[]> {
  const baseUrl = (env[PROVIDER_ENV[provider].base]?.trim() || PROVIDER_ENV[provider].defaultBase).replace(/\/+$/, '');
  if (provider === 'brave') return braveSearch(query, apiKey, baseUrl, fetchFn);
  if (provider === 'tavily') return tavilySearch(query, apiKey, baseUrl, fetchFn);
  return exaSearch(query, apiKey, baseUrl, fetchFn);
}
