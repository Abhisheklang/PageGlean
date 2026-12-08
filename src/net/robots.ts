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

  constructor(private readonly config: AppConfig) {}

  private async load(origin: string, trace?: FetchTrace): Promise<Robot> {
    const robotsUrl = `${origin}/robots.txt`;
    try {
      const page = await fetchGuarded(robotsUrl, this.config, process.env, trace);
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
  async isAllowed(url: URL, trace?: FetchTrace): Promise<boolean> {
    const origin = url.origin;
    let entry = this.entries.get(origin);
    if (!entry || entry.expiresAt < Date.now()) {
      entry = { robot: await this.load(origin, trace), expiresAt: Date.now() + SUCCESS_TTL_MS };
      this.entries.set(origin, entry);
    }
    return entry.robot.isAllowed(url.toString(), this.config.userAgent) !== false;
  }

  async assertAllowed(url: URL, trace?: FetchTrace): Promise<void> {
    const allowed = await this.isAllowed(url, trace);
    if (!allowed) {
      throw new ScrapeError(
        'ROBOTS_DISALLOWED',
        `The robots.txt for ${url.hostname} disallows this path for PageGlean, so it was not fetched. Respect the site's rules, or ask the site owner for permission.`,
        403,
      );
    }
  }
}
