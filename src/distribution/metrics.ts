// Prometheus text metrics for the operator. Counts and durations
// only: no address a caller asked for, no host, no key material and
// no page content ever becomes a label, so the endpoint is safe to
// scrape with the rest of a monitoring setup. Route labels are the
// API's own route shapes with identifiers folded away, and anything
// unrecognised folds into one "other" bucket, which keeps the label
// set small no matter what a caller requests.

const KNOWN_PREFIXES = [
  '/api/scrape',
  '/api/extract',
  '/api/compare',
  '/api/infer-schema',
  '/api/ask',
  '/api/entities',
  '/api/crawl',
  '/api/batch',
  '/api/map',
  '/api/search',
  '/api/parse',
  '/api/pick',
  '/api/export',
  '/api/recipes',
  '/api/monitors',
  '/api/schedules',
  '/api/snapshots',
  '/api/keys',
  '/api/admin',
  '/api/jobs',
  '/api/config',
  '/api/openapi.json',
  '/read',
  '/health',
  '/metrics',
];

export function routeLabel(path: string): string {
  for (const prefix of KNOWN_PREFIXES) {
    if (path === prefix) return prefix;
    if (path.startsWith(`${prefix}/`)) {
      // Keep one fixed sub-shape where the API has one, fold the
      // identifier segment away everywhere else.
      const rest = path.slice(prefix.length + 1);
      const tail = rest.split('/').slice(1).join('/');
      const fixed = ['results', 'stream', 'changes', 'check', 'run', 'usage', 'revoke', 'rotate', 'reextract', 'html', 'preview', 'quarry', 'summary', 'session'];
      return tail && fixed.includes(tail) ? `${prefix}/{id}/${tail}` : `${prefix}/{id}`;
    }
  }
  return 'other';
}

interface Series {
  count: number;
  durationMsTotal: number;
}

export class MetricsRegistry {
  private readonly startedAt = Date.now();
  private readonly series = new Map<string, Series>();

  record(method: string, path: string, status: number, durationMs: number): void {
    const key = `${method.toUpperCase()}|${routeLabel(path)}|${Math.floor(status / 100)}xx`;
    const entry = this.series.get(key) ?? { count: 0, durationMsTotal: 0 };
    entry.count += 1;
    entry.durationMsTotal += Math.max(0, durationMs);
    this.series.set(key, entry);
  }

  render(extra: { jobsRunning?: number; jobsQueued?: number; jobsStored?: number } = {}): string {
    const lines: string[] = [
      '# HELP pageglean_up Whether the PageGlean process is answering.',
      '# TYPE pageglean_up gauge',
      'pageglean_up 1',
      '# HELP pageglean_uptime_seconds Seconds since this process started.',
      '# TYPE pageglean_uptime_seconds gauge',
      `pageglean_uptime_seconds ${Math.floor((Date.now() - this.startedAt) / 1000)}`,
      '# HELP pageglean_http_requests_total HTTP requests by method, route shape and status class.',
      '# TYPE pageglean_http_requests_total counter',
    ];
    const keys = [...this.series.keys()].sort();
    for (const key of keys) {
      const [method, route, statusClass] = key.split('|');
      const entry = this.series.get(key) as Series;
      lines.push(
        `pageglean_http_requests_total{method="${method}",route="${route}",status_class="${statusClass}"} ${entry.count}`,
      );
    }
    lines.push(
      '# HELP pageglean_http_request_duration_ms_sum Total handler time in milliseconds, same labels as the request counter.',
      '# TYPE pageglean_http_request_duration_ms_sum counter',
    );
    for (const key of keys) {
      const [method, route, statusClass] = key.split('|');
      const entry = this.series.get(key) as Series;
      lines.push(
        `pageglean_http_request_duration_ms_sum{method="${method}",route="${route}",status_class="${statusClass}"} ${Math.round(entry.durationMsTotal)}`,
      );
    }
    if (extra.jobsStored !== undefined) {
      lines.push(
        '# HELP pageglean_jobs_stored Crawl and batch jobs held in memory.',
        '# TYPE pageglean_jobs_stored gauge',
        `pageglean_jobs_stored ${extra.jobsStored}`,
      );
    }
    if (extra.jobsRunning !== undefined) {
      lines.push(
        '# HELP pageglean_jobs_running Crawl and batch jobs running now.',
        '# TYPE pageglean_jobs_running gauge',
        `pageglean_jobs_running ${extra.jobsRunning}`,
      );
    }
    if (extra.jobsQueued !== undefined) {
      lines.push(
        '# HELP pageglean_jobs_queued Crawl and batch jobs waiting to run.',
        '# TYPE pageglean_jobs_queued gauge',
        `pageglean_jobs_queued ${extra.jobsQueued}`,
      );
    }
    return `${lines.join('\n')}\n`;
  }
}
