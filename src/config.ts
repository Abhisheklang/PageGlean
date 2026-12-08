export const VERSION = '0.1.0';
export const USER_AGENT = 'PageGlean/0.1 (+https://github.com/Abhisheklang/PageGlean)';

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
}

function readInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    port: readInt(env, 'PORT', 3000),
    userAgent: USER_AGENT,
    allowPrivateAddresses: env.PAGEGLEAN_ALLOW_PRIVATE === '1',
    allowBenchmarkRange: env.PAGEGLEAN_ALLOW_BENCHMARKING === '1',
    hostMinIntervalMs: readInt(env, 'PAGEGLEAN_HOST_MIN_INTERVAL_MS', 250),
    minTextChars: readInt(env, 'PAGEGLEAN_MIN_TEXT_CHARS', 200),
    fetchTimeoutMs: readInt(env, 'PAGEGLEAN_FETCH_TIMEOUT_MS', 20000),
    browserTimeoutMs: readInt(env, 'PAGEGLEAN_BROWSER_TIMEOUT_MS', 30000),
    rendererPython: env.PAGEGLEAN_RENDERER_PYTHON || 'python3',
    maxRedirects: 5,
    maxBodyBytes: 10 * 1024 * 1024,
    maxConcurrentScrapes: readInt(env, 'PAGEGLEAN_MAX_CONCURRENT_SCRAPES', 8),
    rateLimitMax: readInt(env, 'PAGEGLEAN_RATE_LIMIT_MAX', 60),
    rateLimitWindowMs: readInt(env, 'PAGEGLEAN_RATE_LIMIT_WINDOW_MS', 60 * 1000),
    maxConcurrentJobs: readInt(env, 'PAGEGLEAN_MAX_CONCURRENT_JOBS', 2),
    jobTtlMs: readInt(env, 'PAGEGLEAN_JOB_TTL_MS', 30 * 60 * 1000),
    maxStoredJobs: readInt(env, 'PAGEGLEAN_MAX_STORED_JOBS', 100),
    dataDir: env.PAGEGLEAN_DATA_DIR || 'data',
    snapshotsEnabled: env.PAGEGLEAN_SNAPSHOTS !== '0',
    snapshotMaxBytes: readInt(env, 'PAGEGLEAN_SNAPSHOT_MAX_BYTES', 512 * 1024 * 1024),
    parseMaxBytes: readInt(env, 'PAGEGLEAN_PARSE_MAX_BYTES', 10 * 1024 * 1024),
    searchBaseUrl: env.PAGEGLEAN_SEARCH_BASE_URL || 'https://www.bing.com/search',
    monitorTickMs: readInt(env, 'PAGEGLEAN_MONITOR_TICK_MS', 5000),
  };
}
