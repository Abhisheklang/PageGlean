import type { AppConfig } from '../config.js';
import { extractContent, type ExtractedContent } from '../clean/convert.js';
import { estimateTokens } from '../clean/tokens.js';
import { ScrapeError } from '../guard/errors.js';
import { fetchGuarded } from '../net/httpClient.js';
import { HostLimiter } from '../net/hostLimiter.js';
import { RobotsCache } from '../net/robots.js';
import { renderWithBrowser } from '../render/browserEngine.js';
import type { SnapshotStore } from '../snapshots/store.js';

export interface QualityReport {
  score: number;
  textLength: number;
  linkDensity: number;
  escalatedToBrowser: boolean;
}

export interface ScrapeResult {
  url: string;
  finalUrl: string;
  status: number;
  title: string | null;
  description: string | null;
  markdown: string;
  links: string[];
  engine: 'fetch' | 'browser';
  quality: QualityReport;
  tokens: {
    rawHtml: number;
    markdown: number;
    savedPercent: number;
  };
  fetchTimeMs: number;
  warnings: string[];
  // Set when the snapshot archive stored this scrape. Absent when the
  // archive is disabled or full.
  snapshotId?: string;
}

// The score is a rough guide built from the two measurements under it:
// longer extracted text reads as a fuller page, and a high share of link
// text reads as a page that is mostly navigation. It is a heuristic for
// triage, not a judgement about the site.
export function qualityScore(textLength: number, linkDensity: number): number {
  const lengthPart = Math.min(1, textLength / 1500);
  const densityPart = 1 - Math.min(1, linkDensity) * 0.6;
  const score = Math.round(100 * lengthPart * densityPart);
  return Math.max(0, Math.min(100, score));
}

export class ScrapeService {
  private readonly robots: RobotsCache;
  private readonly limiter: HostLimiter;

  constructor(
    private readonly config: AppConfig,
    private readonly snapshots?: SnapshotStore,
  ) {
    this.robots = new RobotsCache(config);
    this.limiter = new HostLimiter(config.hostMinIntervalMs);
  }

  async scrape(rawUrl: string): Promise<ScrapeResult> {
    const startedAt = Date.now();
    const warnings: string[] = [];

    let startUrl: URL;
    try {
      startUrl = new URL(rawUrl);
    } catch {
      throw new ScrapeError(
        'INVALID_URL',
        'That does not parse as a URL. Send a full web address, for example https://example.com/page.',
      );
    }

    await this.robots.assertAllowed(startUrl);
    await this.limiter.wait(startUrl.hostname);

    const fetched = await fetchGuarded(startUrl.toString(), this.config);
    let extracted: ExtractedContent = extractContent(fetched.body, fetched.finalUrl);
    let engine: 'fetch' | 'browser' = 'fetch';
    let finalUrl = fetched.finalUrl;
    let status = fetched.status;
    let rawHtml = fetched.body;
    let escalated = false;

    // An error response (a 404 page, say) is reported as it stands.
    // Rendering it in a browser would only dress the error page up, and
    // the caller needs the real status more than a prettier error body.
    if (extracted.textLength < this.config.minTextChars && status < 400) {
      try {
        const rendered = await renderWithBrowser(fetched.finalUrl, this.config);
        const renderedExtract = extractContent(rendered.html, rendered.finalUrl);
        if (renderedExtract.textLength > extracted.textLength) {
          extracted = renderedExtract;
          rawHtml = rendered.html;
        }
        engine = 'browser';
        escalated = true;
        finalUrl = rendered.finalUrl;
        status = rendered.status;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        warnings.push(
          `The plain fetch returned only ${extracted.textLength} characters of text, and the browser render failed, so the result below may be incomplete. Renderer said: ${detail}`,
        );
      }
    }

    const rawTokens = estimateTokens(rawHtml);
    const markdownTokens = estimateTokens(extracted.markdown);
    const savedPercent =
      rawTokens > 0 ? Math.round((1 - markdownTokens / rawTokens) * 1000) / 10 : 0;

    const quality = {
      score: qualityScore(extracted.textLength, extracted.linkDensity),
      textLength: extracted.textLength,
      linkDensity: extracted.linkDensity,
      escalatedToBrowser: escalated,
    };

    // Every successful scrape is archived when a snapshot store is
    // attached. Archiving never fails a scrape: a full or unwritable
    // archive becomes a warning on the result instead.
    let snapshotId: string | undefined;
    if (this.snapshots) {
      try {
        const saved = await this.snapshots.save({
          url: finalUrl,
          requestedUrl: rawUrl,
          status,
          engine,
          qualityScore: quality.score,
          html: rawHtml,
          markdown: extracted.markdown,
        });
        if (saved) {
          snapshotId = saved.id;
        } else {
          warnings.push(
            'This scrape was not saved to the snapshot archive because the archive reached its size limit. The README section on the snapshot archive says how to clear it.',
          );
        }
      } catch {
        warnings.push('This scrape could not be saved to the snapshot archive.');
      }
    }

    return {
      url: rawUrl,
      finalUrl,
      status,
      title: extracted.title,
      description: extracted.description,
      markdown: extracted.markdown,
      links: extracted.links,
      engine,
      quality,
      tokens: {
        rawHtml: rawTokens,
        markdown: markdownTokens,
        savedPercent,
      },
      fetchTimeMs: Date.now() - startedAt,
      warnings,
      ...(snapshotId ? { snapshotId } : {}),
    };
  }
}
