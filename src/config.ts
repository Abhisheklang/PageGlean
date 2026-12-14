export const VERSION = '0.1.0';
export const USER_AGENT = 'PageGlean/0.1 (+https://github.com/Abhisheklang/PageGlean)';

// Thrown when a configuration value is present but not usable. The
// message is written for the operator: it names the variable, the
// values it accepts, and what to do. index.ts prints it and stops;
// a bad value never falls back to a default silently, because a
// mistyped security setting that quietly became the default would
// look exactly like a working server.
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface EmbeddingsSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
}

// An OpenAI-compatible chat endpoint for the language model features,
// or null when the operator has not configured one. The key is a
// secret: it is read from the environment, sent only to the endpoint
// itself, and never logged or served back.
export interface LlmSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
}

// An OpenAI-compatible transcription endpoint for media files, in the
// same shape as the other provider settings.
export interface TranscriptionSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
}

// An OpenAI-compatible speech endpoint (text to speech). The key may
// be null when the operator set only the endpoint and model and each
// caller sends their own key for the request; the endpoint is always
// the operator's, never the caller's choice.
export interface SpeechSettings {
  baseUrl: string;
  apiKey: string | null;
  model: string;
  voice: string;
}

export interface AppConfig {
  port: number;
  userAgent: string;
  allowPrivateAddresses: boolean;
  allowBenchmarkRange: boolean;
  hostMinIntervalMs: number;
  minTextChars: number;
  fetchTimeoutMs: number;
  browserTimeoutMs: number;
  rendererPython: string;
  maxRedirects: number;
  maxBodyBytes: number;
  maxConcurrentScrapes: number;
  maxQueuedScrapes: number;
  rateLimitMax: number;
  rateLimitWindowMs: number;
  maxConcurrentJobs: number;
  jobTtlMs: number;
  maxStoredJobs: number;
  dataDir: string;
  snapshotsEnabled: boolean;
  snapshotMaxBytes: number;
  parseMaxBytes: number;
  searchBaseUrl: string;
  monitorTickMs: number;
  // The operator token that signs the dashboard in and bootstraps key
  // management. Null when the operator has not set one; key management
  // is then closed entirely.
  adminToken: string | null;
  // When true, every /api data endpoint requires a pg- key carrying
  // the matching scope. When false, the API is open to whoever can
  // reach the server, as it was before keys existed.
  requireKeys: boolean;
  keyRateLimitPerMinute: number;
  // Monthly request quota per key. 0 means no quota.
  keyMonthlyQuota: number;
  // Tiered limits: how many blocked-address attempts, browser renders
  // and failed key presentations one source may make inside a minute
  // before that tier answers 429 on its own.
  blockedLimitMax: number;
  browserLimitMax: number;
  authFailLimitMax: number;
  webhookMaxAttempts: number;
  webhookTimeoutMs: number;
  // The OpenAI-compatible embeddings endpoint, or null when the
  // operator has not configured one.
  embeddings: EmbeddingsSettings | null;
  // The OpenAI-compatible chat endpoint behind the language model
  // features, or null when the operator has not configured one.
  llm: LlmSettings | null;
  // The preset that filled the language model settings, when one
  // did: 'ollama' for PAGEGLEAN_LLM_PROVIDER=ollama. Null when the
  // operator set the endpoint variables directly. Recorded so the
  // configuration summary can name the preset without guessing from
  // the address.
  llmPreset: 'ollama' | null;
  // The OpenAI-compatible transcription endpoint for media files, or
  // null when the operator has not configured one.
  transcription: TranscriptionSettings | null;
  // The most embedded audio or video files one scrape transcribes
  // when asked to (PAGEGLEAN_TRANSCRIBE_MAX_EMBEDDED, default 3).
  // Bounds the provider calls and the fetch work one page can cause.
  transcribeMaxEmbedded: number;
  // The path of a Quarry pages.jsonl file the export endpoint appends
  // to, when the operator points it at a Quarry checkout's data file
  // (PAGEGLEAN_QUARRY_PAGES_PATH). Null when unset: the export then
  // only returns the records, and the operator files them by hand.
  quarryPagesPath: string | null;
  // The largest maxPages one crawl may ask for
  // (PAGEGLEAN_CRAWL_MAX_PAGES). The per-request value is checked
  // against this operator cap, so a big crawl is a deployment choice,
  // not something a caller can raise on its own.
  crawlMaxPages: number;
  // The most URLs one crawl tracks in its frontier, however large the
  // sitemap and link graph are (PAGEGLEAN_CRAWL_MAX_DISCOVERED).
  crawlMaxDiscovered: number;
  // When true (the default), jobs and crawl frontiers are written to
  // jobs.json in the data directory and unfinished jobs resume after
  // a restart. PAGEGLEAN_JOBS_PERSIST=0 keeps jobs in memory only.
  jobsPersist: boolean;
  // The browser engine renders use unless a capture asks for another
  // (PAGEGLEAN_BROWSER_ENGINE: chromium, firefox or webkit). The
  // matching Playwright browser must be installed for the renderer
  // Python; a missing one is a plain render error naming the engine.
  browserEngine: 'chromium' | 'firefox' | 'webkit';
  // A remote Chromium DevTools Protocol endpoint the operator runs
  // (PAGEGLEAN_BROWSER_CDP_ENDPOINT), or null to launch a local
  // browser. Operator-only on purpose: a caller-supplied CDP address
  // would hand the caller control of a browser inside the network.
  // Chromium only; Firefox and WebKit renders ignore it and say so.
  browserCdpEndpoint: string | null;
  // The passphrase browser profile state is encrypted with at rest
  // (PAGEGLEAN_PROFILE_ENCRYPTION_KEY), or null to use a generated
  // key file kept beside the profiles with owner-only permissions.
  // A secret: read from the environment, never logged or served.
  profileEncryptionKey: string | null;
  // The largest single file a browser download capture returns
  // (PAGEGLEAN_DOWNLOAD_MAX_BYTES). Bigger downloads are refused and
  // reported, never truncated into a corrupt file.
  downloadMaxBytes: number;
  // The OpenAI-compatible speech endpoint behind POST /api/speech, or
  // null when the operator has not configured one. Speech then
  // answers 501; PageGlean ships no voice of its own.
  speech: SpeechSettings | null;
  // Most characters one speech request may carry
  // (PAGEGLEAN_SPEECH_MAX_CHARS) and most audio bytes one speech
  // answer may return (PAGEGLEAN_SPEECH_MAX_BYTES).
  speechMaxChars: number;
  speechMaxBytes: number;
}

function readInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^-?\d+$/.test(raw.trim()) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError(
      `${name} must be a whole number between ${min} and ${max}. Got "${raw}". Fix the value, or remove the variable to use the default ${fallback}.`,
    );
  }
  return value;
}

function readSwitch(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined) return fallback;
  if (raw === '1') return true;
  if (raw === '0') return false;
  throw new ConfigError(
    `${name} must be 1 or 0. Got "${raw}". Fix the value, or remove the variable to use the default ${fallback ? 1 : 0}.`,
  );
}

function readOptionalString(env: NodeJS.ProcessEnv, name: string): string | null {
  const raw = env[name];
  if (raw === undefined || raw === '') return null;
  return raw;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const requireKeys = readSwitch(env, 'PAGEGLEAN_REQUIRE_KEYS', false);
  const adminToken = readOptionalString(env, 'PAGEGLEAN_ADMIN_TOKEN');
  if (requireKeys && !adminToken) {
    throw new ConfigError(
      'PAGEGLEAN_REQUIRE_KEYS is 1 but PAGEGLEAN_ADMIN_TOKEN is not set. Without an admin token nobody can sign in to the dashboard or create the first key, so the API would be locked to everyone. Set PAGEGLEAN_ADMIN_TOKEN, or set PAGEGLEAN_REQUIRE_KEYS to 0.',
    );
  }

  const searchBaseUrl = env.PAGEGLEAN_SEARCH_BASE_URL || 'https://www.bing.com/search';
  let parsedSearch: URL;
  try {
    parsedSearch = new URL(searchBaseUrl);
  } catch {
    throw new ConfigError(
      `PAGEGLEAN_SEARCH_BASE_URL must be a full web address. Got "${searchBaseUrl}". Fix the value, or remove the variable to use the default https://www.bing.com/search.`,
    );
  }
  if (parsedSearch.protocol !== 'http:' && parsedSearch.protocol !== 'https:') {
    throw new ConfigError(
      `PAGEGLEAN_SEARCH_BASE_URL must start with http:// or https://. Got "${searchBaseUrl}".`,
    );
  }

  const dataDir = env.PAGEGLEAN_DATA_DIR || 'data';
  if (dataDir.trim() === '') {
    throw new ConfigError('PAGEGLEAN_DATA_DIR must name a directory. Got an empty value.');
  }

  // One provider triple (base URL, key, model) read the same way for
  // every provider feature: all three set, or none. A partial setup is
  // a startup error naming what is missing, because a provider that is
  // half configured would otherwise fail later, per request, in ways
  // that look like the provider's fault. When a preset supplies
  // defaults (the Ollama preset below), the defaults fill whatever the
  // operator left unset instead of erroring: naming a preset is itself
  // a complete instruction.
  const readProvider = (
    label: string,
    names: { baseUrl: string; apiKey: string; model: string },
    defaults?: EmbeddingsSettings,
  ): EmbeddingsSettings | null => {
    const parts: Array<[string, string | null]> = [
      [names.baseUrl, readOptionalString(env, names.baseUrl)],
      [names.apiKey, readOptionalString(env, names.apiKey)],
      [names.model, readOptionalString(env, names.model)],
    ];
    const missing = parts.filter(([, value]) => value === null);
    if (missing.length === 0) {
      return {
        baseUrl: parts[0]?.[1] as string,
        apiKey: parts[1]?.[1] as string,
        model: parts[2]?.[1] as string,
      };
    }
    if (defaults) {
      return {
        baseUrl: parts[0]?.[1] ?? defaults.baseUrl,
        apiKey: parts[1]?.[1] ?? defaults.apiKey,
        model: parts[2]?.[1] ?? defaults.model,
      };
    }
    if (missing.length < 3) {
      throw new ConfigError(
        `The ${label} settings are incomplete: ${missing.map(([name]) => name).join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set. Set all three of ${names.baseUrl}, ${names.apiKey} and ${names.model}, or remove all three to leave ${label} off.`,
      );
    }
    return null;
  };

  // The one named provider preset. PAGEGLEAN_LLM_PROVIDER=ollama
  // points the language model and embeddings layers at a local Ollama
  // server's OpenAI-compatible endpoint, with the model names the
  // DeskDora pattern uses; every part can still be overridden by its
  // own variable, and the key is optional because a local Ollama
  // server does not check one (the placeholder below is sent as the
  // Bearer value the endpoint shape expects and is ignored there).
  const providerPreset = readOptionalString(env, 'PAGEGLEAN_LLM_PROVIDER');
  if (providerPreset !== null && providerPreset !== 'ollama') {
    throw new ConfigError(
      `PAGEGLEAN_LLM_PROVIDER must be ollama, the one preset PageGlean ships, or unset. Got "${providerPreset}". Set it to ollama to use a local Ollama server, or remove it and set the provider variables directly.`,
    );
  }
  const ollamaDefaults: EmbeddingsSettings | undefined =
    providerPreset === 'ollama'
      ? { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'ollama', model: 'qwen2.5:1.5b' }
      : undefined;
  const ollamaEmbeddingDefaults: EmbeddingsSettings | undefined =
    providerPreset === 'ollama'
      ? { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'ollama', model: 'nomic-embed-text' }
      : undefined;

  const embeddings = readProvider(
    'embeddings',
    {
      baseUrl: 'PAGEGLEAN_EMBEDDINGS_BASE_URL',
      apiKey: 'PAGEGLEAN_EMBEDDINGS_API_KEY',
      model: 'PAGEGLEAN_EMBEDDINGS_MODEL',
    },
    ollamaEmbeddingDefaults,
  );
  const llm = readProvider(
    'language model',
    {
      baseUrl: 'PAGEGLEAN_LLM_BASE_URL',
      apiKey: 'PAGEGLEAN_LLM_API_KEY',
      model: 'PAGEGLEAN_LLM_MODEL',
    },
    ollamaDefaults,
  );
  const transcription = readProvider('transcription', {
    baseUrl: 'PAGEGLEAN_TRANSCRIBE_BASE_URL',
    apiKey: 'PAGEGLEAN_TRANSCRIBE_API_KEY',
    model: 'PAGEGLEAN_TRANSCRIBE_MODEL',
  });

  // Speech settings: endpoint and model together, key optional (a
  // caller key can stand in for it per request), voice optional with
  // a plain default. A key or voice on its own is a startup error,
  // like every other partial provider setup.
  const speechBaseUrl = readOptionalString(env, 'PAGEGLEAN_SPEECH_BASE_URL');
  const speechApiKey = readOptionalString(env, 'PAGEGLEAN_SPEECH_API_KEY');
  const speechModel = readOptionalString(env, 'PAGEGLEAN_SPEECH_MODEL');
  const speechVoice = readOptionalString(env, 'PAGEGLEAN_SPEECH_VOICE');
  let speech: SpeechSettings | null = null;
  if (speechBaseUrl !== null || speechModel !== null || speechApiKey !== null || speechVoice !== null) {
    if (speechBaseUrl === null || speechModel === null) {
      const missing = [
        ...(speechBaseUrl === null ? ['PAGEGLEAN_SPEECH_BASE_URL'] : []),
        ...(speechModel === null ? ['PAGEGLEAN_SPEECH_MODEL'] : []),
      ];
      throw new ConfigError(
        `The speech settings are incomplete: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set. Set PAGEGLEAN_SPEECH_BASE_URL and PAGEGLEAN_SPEECH_MODEL together (PAGEGLEAN_SPEECH_API_KEY and PAGEGLEAN_SPEECH_VOICE are optional), or remove all four to leave speech off.`,
      );
    }
    let parsedSpeech: URL;
    try {
      parsedSpeech = new URL(speechBaseUrl);
    } catch {
      throw new ConfigError(
        'PAGEGLEAN_SPEECH_BASE_URL must be a full web address, for example https://api.openai.com/v1. Fix the value, or remove the speech variables to leave speech off.',
      );
    }
    if (parsedSpeech.protocol !== 'http:' && parsedSpeech.protocol !== 'https:') {
      throw new ConfigError(
        `PAGEGLEAN_SPEECH_BASE_URL must start with http:// or https://. Got a ${parsedSpeech.protocol} address.`,
      );
    }
    speech = {
      baseUrl: speechBaseUrl.replace(/\/+$/, ''),
      apiKey: speechApiKey,
      model: speechModel,
      voice: speechVoice ?? 'alloy',
    };
  }

  const browserEngineRaw = readOptionalString(env, 'PAGEGLEAN_BROWSER_ENGINE') ?? 'chromium';
  if (
    browserEngineRaw !== 'chromium' &&
    browserEngineRaw !== 'firefox' &&
    browserEngineRaw !== 'webkit'
  ) {
    throw new ConfigError(
      `PAGEGLEAN_BROWSER_ENGINE must be chromium, firefox or webkit. Got "${browserEngineRaw}". Fix the value, or remove the variable to use chromium.`,
    );
  }
  const browserEngine = browserEngineRaw;

  const browserCdpEndpoint = readOptionalString(env, 'PAGEGLEAN_BROWSER_CDP_ENDPOINT');
  if (browserCdpEndpoint !== null) {
    let parsedCdp: URL;
    try {
      parsedCdp = new URL(browserCdpEndpoint);
    } catch {
      throw new ConfigError(
        'PAGEGLEAN_BROWSER_CDP_ENDPOINT must be a full address, for example http://127.0.0.1:9222. Fix the value, or remove the variable to launch a local browser.',
      );
    }
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsedCdp.protocol)) {
      throw new ConfigError(
        `PAGEGLEAN_BROWSER_CDP_ENDPOINT must start with http://, https://, ws:// or wss://. Got a ${parsedCdp.protocol} address.`,
      );
    }
  }

  return {
    port: readInt(env, 'PORT', 3000, 1, 65535),
    userAgent: USER_AGENT,
    allowPrivateAddresses: readSwitch(env, 'PAGEGLEAN_ALLOW_PRIVATE', false),
    allowBenchmarkRange: readSwitch(env, 'PAGEGLEAN_ALLOW_BENCHMARKING', false),
    hostMinIntervalMs: readInt(env, 'PAGEGLEAN_HOST_MIN_INTERVAL_MS', 250, 0, 60_000),
    minTextChars: readInt(env, 'PAGEGLEAN_MIN_TEXT_CHARS', 200, 0, 1_000_000),
    fetchTimeoutMs: readInt(env, 'PAGEGLEAN_FETCH_TIMEOUT_MS', 20_000, 100, 300_000),
    browserTimeoutMs: readInt(env, 'PAGEGLEAN_BROWSER_TIMEOUT_MS', 30_000, 100, 300_000),
    rendererPython: env.PAGEGLEAN_RENDERER_PYTHON || 'python3',
    maxRedirects: 5,
    maxBodyBytes: 10 * 1024 * 1024,
    maxConcurrentScrapes: readInt(env, 'PAGEGLEAN_MAX_CONCURRENT_SCRAPES', 8, 1, 1000),
    maxQueuedScrapes: readInt(env, 'PAGEGLEAN_MAX_QUEUED_SCRAPES', 32, 0, 10_000),
    rateLimitMax: readInt(env, 'PAGEGLEAN_RATE_LIMIT_MAX', 60, 1, 1_000_000),
    rateLimitWindowMs: readInt(env, 'PAGEGLEAN_RATE_LIMIT_WINDOW_MS', 60_000, 100, 3_600_000),
    maxConcurrentJobs: readInt(env, 'PAGEGLEAN_MAX_CONCURRENT_JOBS', 2, 1, 100),
    jobTtlMs: readInt(env, 'PAGEGLEAN_JOB_TTL_MS', 30 * 60 * 1000, 0, 7 * 24 * 60 * 60 * 1000),
    maxStoredJobs: readInt(env, 'PAGEGLEAN_MAX_STORED_JOBS', 100, 1, 100_000),
    dataDir,
    snapshotsEnabled: readSwitch(env, 'PAGEGLEAN_SNAPSHOTS', true),
    snapshotMaxBytes: readInt(
      env,
      'PAGEGLEAN_SNAPSHOT_MAX_BYTES',
      512 * 1024 * 1024,
      0,
      1024 * 1024 * 1024 * 1024,
    ),
    parseMaxBytes: readInt(env, 'PAGEGLEAN_PARSE_MAX_BYTES', 10 * 1024 * 1024, 1, 100 * 1024 * 1024),
    searchBaseUrl,
    monitorTickMs: readInt(env, 'PAGEGLEAN_MONITOR_TICK_MS', 5000, 250, 3_600_000),
    adminToken,
    requireKeys,
    keyRateLimitPerMinute: readInt(env, 'PAGEGLEAN_KEY_RATE_LIMIT_PER_MINUTE', 60, 1, 100_000),
    keyMonthlyQuota: readInt(env, 'PAGEGLEAN_KEY_MONTHLY_QUOTA', 10_000, 0, 100_000_000),
    blockedLimitMax: readInt(env, 'PAGEGLEAN_BLOCKED_LIMIT_MAX', 10, 1, 10_000),
    browserLimitMax: readInt(env, 'PAGEGLEAN_BROWSER_LIMIT_MAX', 10, 1, 10_000),
    authFailLimitMax: readInt(env, 'PAGEGLEAN_AUTH_FAIL_LIMIT_MAX', 20, 1, 10_000),
    webhookMaxAttempts: readInt(env, 'PAGEGLEAN_WEBHOOK_MAX_ATTEMPTS', 3, 1, 10),
    webhookTimeoutMs: readInt(env, 'PAGEGLEAN_WEBHOOK_TIMEOUT_MS', 10_000, 100, 60_000),
    embeddings,
    llm,
    llmPreset: providerPreset === 'ollama' ? 'ollama' : null,
    transcription,
    transcribeMaxEmbedded: readInt(env, 'PAGEGLEAN_TRANSCRIBE_MAX_EMBEDDED', 3, 1, 10),
    quarryPagesPath: readOptionalString(env, 'PAGEGLEAN_QUARRY_PAGES_PATH'),
    crawlMaxPages: readInt(env, 'PAGEGLEAN_CRAWL_MAX_PAGES', 1000, 1, 100_000),
    crawlMaxDiscovered: readInt(env, 'PAGEGLEAN_CRAWL_MAX_DISCOVERED', 10_000, 10, 1_000_000),
    jobsPersist: readSwitch(env, 'PAGEGLEAN_JOBS_PERSIST', true),
    browserEngine,
    browserCdpEndpoint,
    profileEncryptionKey: readOptionalString(env, 'PAGEGLEAN_PROFILE_ENCRYPTION_KEY'),
    speech,
    speechMaxChars: readInt(env, 'PAGEGLEAN_SPEECH_MAX_CHARS', 4000, 1, 20_000),
    speechMaxBytes: readInt(
      env,
      'PAGEGLEAN_SPEECH_MAX_BYTES',
      10 * 1024 * 1024,
      1024,
      100 * 1024 * 1024,
    ),
    downloadMaxBytes: readInt(
      env,
      'PAGEGLEAN_DOWNLOAD_MAX_BYTES',
      10 * 1024 * 1024,
      1024,
      100 * 1024 * 1024,
    ),
  };
}
