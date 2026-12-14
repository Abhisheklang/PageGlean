import robotsParser from 'robots-parser';

type Robot = ReturnType<typeof robotsParser>;
import type { AppConfig } from '../config.js';
import { ScrapeError } from '../guard/errors.js';
import { fetchGuarded, type FetchTrace } from './httpClient.js';

interface CacheEntry {
  robot: Robot;
  expiresAt: number;
}

const SUCCESS_TTL_MS = 10 * 60 * 1000;
const FAILURE_TTL_MS = 60 * 1000;

export class RobotsCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(
    private readonly config: AppConfig,
    private readonly fetchFn: typeof fetchGuarded = fetchGuarded,
  ) {}

  private async load(origin: string, trace?: FetchTrace): Promise<Robot> {
    const robotsUrl = `${origin}/robots.txt`;
    try {
      const page = await this.fetchFn(robotsUrl, this.config, process.env, trace);
      const robot = robotsParser(robotsUrl, page.body);
      this.entries.set(origin, { robot, expiresAt: Date.now() + SUCCESS_TTL_MS });
      return robot;
    } catch {
      // A robots.txt that cannot be read means the site published no rules
      // PageGlean can see. Standard practice treats that as no restriction,
      // so cache an empty rule set for a short time and carry on.
      const robot = robotsParser(robotsUrl, '');
      this.entries.set(origin, { robot, expiresAt: Date.now() + FAILURE_TTL_MS });
      return robot;
    }
  }

  // Answers whether this user agent may fetch the URL, without throwing.
  // The map and crawl code use it to filter URL lists, where a disallowed
  // entry is skipped rather than treated as an error. The optional trace
  // is passed to the robots.txt fetch when one happens; a cached rule
  // set means no fetch, and the trace stays silent, which privacy mode
  // reports as it is: no network contact for robots this time.
  async isAllowed(url: URL, trace?: FetchTrace, userAgent?: string): Promise<boolean> {
    const origin = url.origin;
    let entry = this.entries.get(origin);
    if (!entry || entry.expiresAt < Date.now()) {
      entry = { robot: await this.load(origin, trace), expiresAt: Date.now() + SUCCESS_TTL_MS };
      this.entries.set(origin, entry);
    }
    return entry.robot.isAllowed(url.toString(), userAgent ?? this.config.userAgent) !== false;
  }

  private async robotFor(origin: string): Promise<Robot> {
    let entry = this.entries.get(origin);
    if (!entry || entry.expiresAt < Date.now()) {
      entry = { robot: await this.load(origin), expiresAt: Date.now() + SUCCESS_TTL_MS };
      this.entries.set(origin, entry);
    }
    return entry.robot;
  }

  // The crawl delay robots.txt asks this agent to keep between
  // requests to the origin, in milliseconds, or null when it asks for
  // none. The crawler honours it on top of its own spacing.
  async crawlDelayMs(origin: string, userAgent?: string): Promise<number | null> {
    const robot = await this.robotFor(origin);
    const seconds = robot.getCrawlDelay(userAgent ?? this.config.userAgent);
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null;
    return Math.round(seconds * 1000);
  }

  // The sitemap addresses robots.txt declares for the origin. Site
  // mapping and crawl seeding read them as a discovery source beside
  // the conventional /sitemap.xml.
  async sitemapUrls(origin: string): Promise<string[]> {
    const robot = await this.robotFor(origin);
    try {
      return robot.getSitemaps();
    } catch {
      return [];
    }
  }

  async assertAllowed(url: URL, trace?: FetchTrace, userAgent?: string): Promise<void> {
    const allowed = await this.isAllowed(url, trace, userAgent);
    if (!allowed) {
      throw new ScrapeError(
        'ROBOTS_DISALLOWED',
        `The robots.txt for ${url.hostname} disallows this path for PageGlean, so it was not fetched. Respect the site's rules, or ask the site owner for permission.`,
        403,
      );
    }
  }
}
