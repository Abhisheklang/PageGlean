import { createHash } from 'node:crypto';
import type { AppConfig } from '../config.js';
import { extractContent, type ExtractedContent } from '../clean/convert.js';
import {
  EMBEDDINGS_NOT_CONFIGURED_MESSAGE,
  EmbeddingsError,
  embeddingsConfigured,
  embeddingsForText,
  type EmbeddingsBlock,
} from '../embeddings/client.js';
import { estimateTokens } from '../clean/tokens.js';
import { ScrapeError } from '../guard/errors.js';
import {
  EMBEDDED_TRANSCRIBE_NOT_CONFIGURED_MESSAGE,
  TRANSCRIBE_NOT_CONFIGURED_MESSAGE,
  TranscriptionError,
  transcribeMedia,
  transcriptionConfigured,
} from '../llm/transcribe.js';
import {
  fetchGuardedBytes,
  postGuardedJson,
  type FetchedBytes,
  type FetchTrace,
} from '../net/httpClient.js';
import {
  backoffMs,
  detectBlock,
  retryAfterMs,
  type BlockReport,
} from '../net/blockDetect.js';
import {
  chunkMarkdown,
  fitMarkdown,
  shapeOutput,
  truncateToTokenBudget,
  type MarkdownChunk,
  type ShapedOutput,
} from '../clean/shape.js';
import {
  applyPreset,
  scopeCookies,
  validateExcludedTags,
  validateHeaders,
  validateLocale,
  validateProxies,
  validateReferer,
  validateScript,
  validateSelectors,
  validateTimezone,
  validateUserAgent,
  type PageControls,
} from './options.js';
import { ScrapeCache } from './cache.js';
import { logEvent } from '../security/log.js';
import { collectEmbeddedMedia, type EmbeddedMedia } from './embeddedMedia.js';
import { HostLimiter } from '../net/hostLimiter.js';
import { looksLikeFile, parseFetchedFile } from '../parse/remote.js';
import type { ParseFormat } from '../parse/parseFile.js';
import { RobotsCache } from '../net/robots.js';
import { decodeBody, looksBinary } from '../net/decode.js';
import type { ActionResult, BrowserAction } from '../render/actions.js';
import { renderWithBrowser, type BrowserRequestRecord } from '../render/browserEngine.js';
import type { SnapshotStore } from '../snapshots/store.js';

export interface QualityReport {
  score: number;
  textLength: number;
  linkDensity: number;
  escalatedToBrowser: boolean;
}

export interface NetworkLogEntry {
  host: string;
  reason: 'page' | 'redirect' | 'robots' | 'subresource';
  decision: 'allowed' | 'blocked';
  count?: number;
}

export interface CitationSource {
  index: number;
  url: string;
  title: string | null;
  fetchedAt: string;
  snapshotId?: string;
}

export interface AttemptStat {
  attempt: number;
  status: number | null;
  durationMs: number;
  // Index into the caller's proxy list, or null for a direct fetch.
  // The proxy address itself, credentials included, is never reported.
  proxyIndex: number | null;
  outcome: 'response' | 'error';
  blockReason?: string;
  delayBeforeNextMs?: number;
}

export interface CacheReport {
  mode: string;
  hit: boolean;
  ageMs?: number;
  etag?: string;
  revalidated?: boolean;
}

export interface CaptchaHookReport {
  configured: true;
  invoked: boolean;
  webhookStatus?: number;
  detail: string;
}

export interface ScrapeOptions extends PageControls {
  // Browser actions to perform before the page is read. Giving any
  // action (or asking for a screenshot) makes the scrape run in the
  // browser instead of starting with a plain fetch.
  actions?: BrowserAction[];
  includeScreenshot?: boolean;
  // Privacy mode: the result carries a network log of every host the
  // scrape contacted and the guard's decision for each contact.
  privacyMode?: boolean;
  // 'citations' annotates the markdown's headings with a source number
  // and adds the sources list described by CitationSource.
  format?: 'citations';
  // Also embed the markdown with the configured embeddings endpoint.
  // Unconfigured, the result carries a warning instead of vectors.
  includeEmbeddings?: boolean;
  // Transcribe the audio and video files the page embeds, up to the
  // configured cap, and append each transcript to the markdown beside
  // a heading naming the media address. Unconfigured, the page is
  // returned as normal with a warning naming the missing settings.
  transcribeMedia?: boolean;
  // Include the page's raw HTML in the result, cut at a fixed length
  // with a flag saying so when it was cut. The playground asks for
  // this to show the raw page beside the cleaned markdown.
  includeHtml?: boolean;
  // The API key this scrape is running for, when one is. It is
  // recorded on the stored snapshot so the archive can keep one key
  // holder's scrapes from another; it changes nothing about the
  // scrape itself.
  ownerKeyId?: string | null;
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
  // Set when a screenshot was asked for and came back under the size
  // cap: the PNG of the visible viewport, base64 encoded, and its size.
  screenshot?: string;
  screenshotBytes?: number;
  // One entry per browser action, in order, when actions were given.
  actionResults?: ActionResult[];
  // Set in privacy mode: every host contacted, why, and the guard's
  // decision. See the README's privacy mode section for what the log
  // can and cannot see.
  networkLog?: NetworkLogEntry[];
  // Set when the citations format was asked for.
  sources?: CitationSource[];
  // Set when embeddings were asked for and the configured endpoint
  // returned them: the model name and one vector per markdown chunk.
  embeddings?: EmbeddingsBlock;
  // Set when raw HTML was asked for: the page's HTML as fetched or
  // rendered, cut at the documented length, with htmlTruncated set
  // when the cut removed anything.
  html?: string;
  htmlTruncated?: boolean;
  // Output shaping, when asked for: the pruned fit variant, chunks
  // with overlap, and the shaped export body for the chosen format.
  fitMarkdown?: string;
  chunks?: MarkdownChunk[];
  output?: ShapedOutput;
  truncated?: boolean;
  // Block detection: the named wall this scrape met, when it met one.
  block?: BlockReport;
  // Per-attempt stats when retry or caller proxies were in play.
  attempts?: AttemptStat[];
  cache?: CacheReport;
  scriptResult?: { ok: boolean; error?: string; durationMs: number };
  waitSatisfied?: boolean;
  captchaHook?: CaptchaHookReport;
  // Set when the address served a file (PDF, DOCX, XLSX, CSV, XML,
  // JSON or an image) instead of a page: the file was read by the
  // parse pipeline and its markdown is the result's markdown. data
  // carries the structured form where the format has one and it is
  // small enough to return; vision names the OCR or caption provider
  // when one read the file.
  file?: {
    format: ParseFormat;
    filename: string | null;
    pages?: number;
    data?: unknown;
    vision?: { mode: 'ocr' | 'caption'; model: string };
  };
}

// The largest screenshot a scrape returns. A bigger capture is left out
// with a warning rather than inflating every response that asked for
// one.
const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;

// The most raw HTML a scrape returns when HTML is asked for. A longer
// page is cut at this length and the result says so, rather than the
// response growing without bound to mirror whatever was fetched.
const MAX_RETURNED_HTML_CHARS = 1_000_000;

// Media detection for the transcription path: a response is media when
// its content type says audio or video, or when the address it finally
// landed on ends in a common media file extension (some servers answer
// media files with a generic content type). The extension lists are
// deliberately short and ordinary.
const AUDIO_EXTENSIONS = ['.mp3', '.wav', '.m4a', '.ogg', '.oga', '.flac', '.aac', '.opus'];
const VIDEO_EXTENSIONS = ['.mp4', '.webm', '.mov', '.mkv', '.avi', '.m4v'];

function mediaKindOf(contentType: string, finalUrl: string): 'audio' | 'video' | null {
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (type.startsWith('audio/')) return 'audio';
  if (type.startsWith('video/')) return 'video';
  let pathname = '';
  try {
    pathname = new URL(finalUrl).pathname.toLowerCase();
  } catch {
    return null;
  }
  if (AUDIO_EXTENSIONS.some((extension) => pathname.endsWith(extension))) return 'audio';
  if (VIDEO_EXTENSIONS.some((extension) => pathname.endsWith(extension))) return 'video';
  return null;
}

function mediaFilename(finalUrl: string): string {
  try {
    const base = new URL(finalUrl).pathname.split('/').filter(Boolean).pop();
    if (base && base.includes('.')) return decodeURIComponent(base);
  } catch {
    // Fall through to the plain name below.
  }
  return 'media';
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

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return 'unparseable';
  }
}

// Folds the browser's request records into network log entries: one
// entry for the page load itself (in browser-led scrapes, where no
// plain fetch happened) and one per host and decision for the
// subresources, counted.
function browserLogEntries(
  requests: BrowserRequestRecord[],
  finalUrl: string,
  includePageEntry: boolean,
): NetworkLogEntry[] {
  const entries: NetworkLogEntry[] = [];
  if (includePageEntry) {
    entries.push({ host: hostOf(finalUrl), reason: 'page', decision: 'allowed' });
  }
  const grouped = new Map<string, NetworkLogEntry>();
  for (const request of requests) {
    if (request.resourceType === 'document') continue;
    const key = `${hostOf(request.url)}|${request.decision}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.count = (existing.count ?? 1) + 1;
    } else {
      grouped.set(key, {
        host: hostOf(request.url),
        reason: 'subresource',
        decision: request.decision,
        count: 1,
      });
    }
  }
  entries.push(...grouped.values());
  return entries;
}

export interface ScrapeInternal {
  result: ScrapeResult;
  html: string;
  linkAnchors: Map<string, string>;
}

export class ScrapeService {
  private readonly robots: RobotsCache;
  private readonly limiter: HostLimiter;
  private readonly cache = new ScrapeCache();

  constructor(
    private readonly config: AppConfig,
    private readonly snapshots?: SnapshotStore,
  ) {
    this.robots = new RobotsCache(config);
    this.limiter = new HostLimiter(config.hostMinIntervalMs);
  }

  async scrape(rawUrl: string, options: ScrapeOptions = {}): Promise<ScrapeResult> {
    return (await this.scrapeInternal(rawUrl, options)).result;
  }

  // Records tags on a stored snapshot, for the crawl's auto-tagging:
  // the tags are computed from a finished scrape's markdown, so they
  // can only be attached after the snapshot exists. A missing archive
  // or snapshot is not an error; the tags simply live on the crawl
  // result alone.
  async attachSnapshotTags(snapshotId: string, tags: string[]): Promise<void> {
    if (!this.snapshots || tags.length === 0) return;
    await this.snapshots.setTags(snapshotId, tags).catch(() => undefined);
  }

  // The media path of a scrape: the address served an audio or video
  // file, fetched through the same guarded fetch (and so the same
  // address checks and size cap) as any page. With a transcription
  // provider configured, the bytes are sent to it and the transcript
  // becomes the result's markdown, with a warning saying the source
  // was media and that the file was sent to the provider. Without
  // one, the scrape is refused with the plain configuration message:
  // a media file is never dressed up as a page.
  private async transcribeScrape(args: {
    rawUrl: string;
    fetched: FetchedBytes;
    kind: 'audio' | 'video';
    startedAt: number;
    warnings: string[];
    options: ScrapeOptions;
    networkLog: NetworkLogEntry[];
  }): Promise<ScrapeInternal> {
    const { rawUrl, fetched, kind, startedAt, warnings, options, networkLog } = args;
    if (!transcriptionConfigured(this.config)) {
      throw new ScrapeError('TRANSCRIPTION_NOT_CONFIGURED', TRANSCRIBE_NOT_CONFIGURED_MESSAGE, 400);
    }
    let transcript: { text: string; model: string };
    try {
      transcript = await transcribeMedia(
        this.config,
        fetched.bytes,
        mediaFilename(fetched.finalUrl),
        fetched.contentType,
      );
    } catch (error) {
      throw new ScrapeError(
        'TRANSCRIPTION_FAILED',
        error instanceof TranscriptionError
          ? error.message
          : 'The transcription call failed before a transcript came back.',
        502,
      );
    }
    const markdown = transcript.text.trim();
    warnings.push(
      `This address served a ${kind} file, not a page. The markdown below is a transcript of it, made by the transcription provider configured on this server (model ${transcript.model}); the media file was sent to that provider to be transcribed.`,
    );
    const markdownTokens = estimateTokens(markdown);
    // The token receipt compares like with like where it can: the raw
    // side is the media file's byte count expressed in the same rough
    // four-bytes-a-token terms the estimator uses for text.
    const rawTokens = Math.max(1, Math.round(fetched.bytes.byteLength / 4));
    const quality = {
      score: qualityScore(markdown.length, 0),
      textLength: markdown.length,
      linkDensity: 0,
      escalatedToBrowser: false,
    };
    let snapshotId: string | undefined;
    if (this.snapshots) {
      try {
        const saved = await this.snapshots.save({
          url: fetched.finalUrl,
          requestedUrl: rawUrl,
          status: fetched.status,
          engine: 'fetch',
          qualityScore: quality.score,
          html: '',
          markdown,
          ownerKeyId: options.ownerKeyId ?? null,
        });
        if (saved) snapshotId = saved.id;
      } catch {
        warnings.push('This scrape could not be saved to the snapshot archive.');
      }
    }
    const result: ScrapeResult = {
      url: rawUrl,
      finalUrl: fetched.finalUrl,
      status: fetched.status,
      title: null,
      description: null,
      markdown,
      links: [],
      engine: 'fetch',
      quality,
      tokens: {
        rawHtml: rawTokens,
        markdown: markdownTokens,
        savedPercent: Math.round((1 - markdownTokens / rawTokens) * 1000) / 10,
      },
      fetchTimeMs: Date.now() - startedAt,
      warnings,
      ...(snapshotId ? { snapshotId } : {}),
      ...(options.privacyMode ? { networkLog } : {}),
    };
    return { result, html: '', linkAnchors: new Map() };
  }

  // The file path of a scrape: the address served a document or data
  // file instead of a page. The bytes the guarded fetch already
  // brought back go through the parse pipeline (parseFetchedFile), so
  // a PDF at a URL gets the document treatment, a DOCX its headings
  // and tables, a CSV its rows. Returns null when the response is a
  // page the HTML cleaner should handle. An error status is not
  // parsed as a file: the caller needs the real status and whatever
  // the error body said, as with an error page.
  private async fileScrape(args: {
    rawUrl: string;
    fetched: FetchedBytes;
    startedAt: number;
    warnings: string[];
    options: ScrapeOptions;
    networkLog: NetworkLogEntry[];
    attempts: AttemptStat[];
  }): Promise<ScrapeInternal | null> {
    const { rawUrl, fetched, startedAt, warnings, options, networkLog, attempts } = args;
    if (fetched.status >= 400) return null;
    if (fetched.bytes.length > this.config.parseMaxBytes) {
      // Only refuse when it really is a file: a large page is the
      // fetch cap's business, not the parse cap's.
      if (!looksLikeFile(fetched.bytes, fetched.contentType, fetched.finalUrl)) return null;
      throw new ScrapeError(
        'PAYLOAD_TOO_LARGE',
        `This address served a file of ${fetched.bytes.length} bytes, more than the parse limit of ${this.config.parseMaxBytes} bytes (PAGEGLEAN_PARSE_MAX_BYTES).`,
        413,
      );
    }
    const outcome = await parseFetchedFile(fetched, {});
    if (!outcome) return null;
    warnings.push(...outcome.warnings);
    warnings.push(
      `This address served a ${outcome.format} file, not a page. The markdown below is the file read by the parse pipeline, the same reading POST /api/parse gives an uploaded file.`,
    );
    // Options that shape a page do not shape a file. Say so rather
    // than dropping them quietly.
    const notApplied: string[] = [];
    if (options.includeHtml) notApplied.push('includeHtml');
    if (options.includeEmbeddings) notApplied.push('includeEmbeddings');
    if (options.transcribeMedia) notApplied.push('transcribeMedia');
    if (options.output) notApplied.push('output');
    if (options.format === 'citations') notApplied.push('format citations');
    if (notApplied.length > 0) {
      warnings.push(
        `These scrape options do not apply to a file and were not used: ${notApplied.join(', ')}.`,
      );
    }
    const markdown = outcome.markdown;
    const markdownTokens = estimateTokens(markdown);
    const rawTokens = Math.max(1, Math.round(fetched.bytes.byteLength / 4));
    const quality = {
      score: qualityScore(markdown.length, 0),
      textLength: markdown.length,
      linkDensity: 0,
      escalatedToBrowser: false,
    };
    let snapshotId: string | undefined;
    if (this.snapshots) {
      try {
        const saved = await this.snapshots.save({
          url: fetched.finalUrl,
          requestedUrl: rawUrl,
          status: fetched.status,
          engine: 'fetch',
          qualityScore: quality.score,
          html: '',
          markdown,
          ownerKeyId: options.ownerKeyId ?? null,
        });
        if (saved) snapshotId = saved.id;
      } catch {
        warnings.push('This scrape could not be saved to the snapshot archive.');
      }
    }
    // Structured data rides along when the format carries it and it
    // is small enough to return whole; a large table stays available
    // through POST /api/parse, which has no such trimming.
    let data: unknown;
    if (outcome.data !== undefined) {
      const serialised = JSON.stringify(outcome.data) ?? '';
      if (serialised.length <= 1024 * 1024) {
        data = outcome.data;
      } else {
        warnings.push(
          'The file carries structured data too large to include in a scrape result, so file.data was left out. POST the address to /api/parse as {"url": "..."} to read it whole.',
        );
      }
    }
    const result: ScrapeResult = {
      url: rawUrl,
      finalUrl: fetched.finalUrl,
      status: fetched.status,
      title: outcome.title,
      description: null,
      markdown,
      links: [],
      engine: 'fetch',
      quality,
      tokens: {
        rawHtml: rawTokens,
        markdown: markdownTokens,
        savedPercent: Math.round((1 - markdownTokens / rawTokens) * 1000) / 10,
      },
      fetchTimeMs: Date.now() - startedAt,
      warnings,
      file: {
        format: outcome.format,
        filename: outcome.filename,
        ...(outcome.pages !== undefined ? { pages: outcome.pages } : {}),
        ...(data !== undefined ? { data } : {}),
        ...(outcome.vision ? { vision: outcome.vision } : {}),
      },
      ...(snapshotId ? { snapshotId } : {}),
      ...(options.privacyMode ? { networkLog } : {}),
      ...(options.retry || attempts.length > 1 ? { attempts } : {}),
    };
    return { result, html: '', linkAnchors: new Map() };
  }

  // Transcribes the media a page embeds, for the transcribeMedia
  // scrape option. Each file goes through the robots rules and the
  // same guarded fetch as a page, under the same size cap, and is
  // sent to the configured transcription provider; the transcript
  // comes back as a markdown section headed by the media address, so
  // a reader can always tell which words came from which file. The
  // count is capped by PAGEGLEAN_TRANSCRIBE_MAX_EMBEDDED. A file that
  // cannot be fetched or transcribed becomes a warning naming it; the
  // page itself is never failed by its embedded media. With no
  // provider configured the section is empty and the warning names
  // the missing settings, and the page returns as normal.
  private async transcribeEmbedded(
    media: EmbeddedMedia[],
    warnings: string[],
  ): Promise<string> {
    if (!transcriptionConfigured(this.config)) {
      warnings.push(EMBEDDED_TRANSCRIBE_NOT_CONFIGURED_MESSAGE);
      return '';
    }
    const chosen = media.slice(0, this.config.transcribeMaxEmbedded);
    if (media.length > chosen.length) {
      warnings.push(
        `The page embeds ${media.length} audio or video files, and only the first ${chosen.length} were transcribed. The cap is set by PAGEGLEAN_TRANSCRIBE_MAX_EMBEDDED.`,
      );
    }
    const sections: string[] = [];
    for (const item of chosen) {
      try {
        await this.robots.assertAllowed(new URL(item.url));
        const fetched = await fetchGuardedBytes(item.url, this.config, process.env);
        if (fetched.status < 200 || fetched.status >= 300) {
          throw new Error(`the server answered status ${fetched.status}`);
        }
        const transcript = await transcribeMedia(
          this.config,
          fetched.bytes,
          mediaFilename(item.url),
          fetched.contentType || (item.kind === 'audio' ? 'audio/wav' : 'video/mp4'),
        );
        sections.push(
          `## Transcript of embedded ${item.kind}: ${item.url}\n\n${transcript.text.trim()}`,
        );
        warnings.push(
          `The embedded ${item.kind} file at ${item.url} was sent to the transcription provider configured on this server (model ${transcript.model}); its transcript is appended to the markdown under a heading naming that address.`,
        );
      } catch (error) {
        const detail =
          error instanceof ScrapeError || error instanceof TranscriptionError
            ? error.message
            : error instanceof Error
              ? error.message
              : 'the fetch or the transcription call failed';
        warnings.push(`The embedded ${item.kind} file at ${item.url} was not transcribed: ${detail}`);
      }
    }
    return sections.length > 0 ? `\n\n${sections.join('\n\n')}` : '';
  }

  // The scrape itself, with the raw HTML and the link anchor texts kept
  // alongside the public result. Extraction and the crawler build on
  // this; the API serves only the result.
  async scrapeInternal(rawUrl: string, rawOptions: ScrapeOptions = {}): Promise<ScrapeInternal> {
    const startedAt = Date.now();
    const warnings: string[] = [];
    const options: ScrapeOptions = { ...rawOptions, ...applyPreset(rawOptions) };

    let startUrl: URL;
    try {
      startUrl = new URL(rawUrl);
    } catch {
      throw new ScrapeError(
        'INVALID_URL',
        'That does not parse as a URL. Send a full web address, for example https://example.com/page.',
      );
    }

    const networkLog: NetworkLogEntry[] = [];
    const fetchTrace: FetchTrace | undefined = options.privacyMode
      ? (entry) => {
          networkLog.push({
            host: hostOf(entry.url),
            reason: entry.hop === 0 ? 'page' : 'redirect',
            decision: entry.decision,
          });
        }
      : undefined;
    const robotsTrace: FetchTrace | undefined = options.privacyMode
      ? (entry) => {
          networkLog.push({ host: hostOf(entry.url), reason: 'robots', decision: entry.decision });
        }
      : undefined;

    // Caller controls are validated before any network contact, so a
    // refused header or an unscoped cookie never travels.
    const headerCheck = validateHeaders(options.headers ?? {});
    const callerHeaders = headerCheck.headers;
    const userAgent = options.userAgent
      ? validateUserAgent(options.userAgent)
      : headerCheck.userAgent
        ? validateUserAgent(headerCheck.userAgent)
        : undefined;
    const referer = options.referer
      ? validateReferer(options.referer)
      : headerCheck.referer
        ? validateReferer(headerCheck.referer)
        : undefined;
    const cookieCheck = scopeCookies(options.cookies ?? [], startUrl);
    const callerCookies = cookieCheck.cookies;
    warnings.push(...cookieCheck.warnings);
    const targetSelectors = validateSelectors(options.targetSelectors, 'target');
    const removeSelectors = validateSelectors(options.removeSelectors, 'remove');
    const excludedTags = validateExcludedTags(options.excludedTags);
    const locale = options.locale ? validateLocale(options.locale) : undefined;
    const timezoneId = options.timezoneId ? validateTimezone(options.timezoneId) : undefined;
    const script = validateScript(options);
    const proxies = validateProxies(options.proxies);
    const extractOptions = {
      targetSelectors,
      removeSelectors,
      excludedTags,
      retention: options.output?.retention,
      markdownStyle: options.output?.markdownStyle,
      includeIframes: options.includeIframes === true,
      includeShadowDom: options.includeShadowDom === true,
    };
    const renderControls = {
      headers: callerHeaders,
      cookies: callerCookies,
      userAgent,
      referer,
      waitFor: options.waitFor,
      viewport: options.viewport,
      locale,
      timezoneId,
      script,
      includeIframes: options.includeIframes === true,
      includeShadowDom: options.includeShadowDom === true,
      proxy: proxies[0],
    };

    // Cache controls. A scrape carrying cookies, custom headers, a
    // script, actions or caller proxies is personalised, so it is
    // never served from or written to the shared cache.
    const cacheMode = options.cache?.mode ?? 'default';
    const cacheable =
      callerCookies.length === 0 &&
      Object.keys(callerHeaders).length === 0 &&
      !script &&
      !(options.actions && options.actions.length > 0) &&
      proxies.length === 0 &&
      !options.includeScreenshot &&
      !options.includeEmbeddings &&
      !options.transcribeMedia;
    if (options.cache && !cacheable) {
      warnings.push(
        'Cache controls were asked for, but this scrape carries cookies, custom headers, a script, actions or caller proxies, so it was fetched fresh and not cached. Personalised scrapes are never cached.',
      );
    }
    const cacheKey = ScrapeCache.keyFor(startUrl.toString(), {
      owner: options.ownerKeyId ?? null,
      targetSelectors,
      removeSelectors,
      excludedTags,
      output: options.output ?? null,
      format: options.format ?? null,
      userAgent: userAgent ?? null,
      referer: referer ?? null,
      locale: locale ?? null,
      timezoneId: timezoneId ?? null,
      viewport: options.viewport ?? null,
      waitFor: options.waitFor ?? null,
      includeIframes: extractOptions.includeIframes,
      includeShadowDom: extractOptions.includeShadowDom,
      includeHtml: options.includeHtml === true,
      privacyMode: options.privacyMode === true,
    });
    const cacheEntry = cacheable ? this.cache.get(cacheKey) : undefined;
    const cacheMaxAgeMs = (options.cache?.maxAgeSeconds ?? 300) * 1000;
    if (cacheMode === 'serve' && cacheEntry && Date.now() - cacheEntry.storedAt <= cacheMaxAgeMs) {
      const hit = structuredClone(cacheEntry.internal);
      hit.result.cache = {
        mode: cacheMode,
        hit: true,
        ageMs: Date.now() - cacheEntry.storedAt,
        ...(cacheEntry.etag ? { etag: cacheEntry.etag } : {}),
      };
      hit.result.fetchTimeMs = Date.now() - startedAt;
      return hit;
    }

    await this.robots.assertAllowed(startUrl, robotsTrace, userAgent);
    await this.limiter.wait(startUrl.hostname);

    let extracted: ExtractedContent | null = null;
    let engine: 'fetch' | 'browser' = 'fetch';
    let finalUrl = startUrl.toString();
    let status = 0;
    let rawHtml = '';
    let escalated = false;
    let screenshot: string | undefined;
    let screenshotBytes: number | undefined;
    let actionResults: ActionResult[] | undefined;
    let scriptResult: ScrapeResult['scriptResult'];
    let waitSatisfied: boolean | undefined;
    let responseHeaders: Record<string, string> = {};
    let responseContentType = '';
    let fetchedEtag: string | undefined;
    let fetchedLastModified: string | undefined;
    const attempts: AttemptStat[] = [];

    const wantsBrowser =
      (options.actions !== undefined && options.actions.length > 0) ||
      options.includeScreenshot === true ||
      options.waitFor !== undefined ||
      script !== undefined ||
      options.viewport !== undefined ||
      timezoneId !== undefined;
    if (script) {
      // Audit trail for caller code: host, size and a hash of the
      // script. The code itself is never logged.
      logEvent('warn', 'script_injection', {
        host: startUrl.hostname,
        scriptChars: script.code.length,
        scriptHash: createHash('sha256').update(script.code).digest('hex').slice(0, 16),
        timeoutMs: script.timeoutMs ?? 2000,
      });
    }

    if (wantsBrowser) {
      try {
        const rendered = await renderWithBrowser(startUrl.toString(), this.config, {
          actions: options.actions,
          screenshot: options.includeScreenshot === true,
          collectRequests: options.privacyMode === true,
          ...renderControls,
        });
        extracted = extractContent(rendered.html, rendered.finalUrl, extractOptions);
        scriptResult = rendered.scriptResult;
        waitSatisfied = rendered.waitSatisfied;
        if (script && scriptResult && !scriptResult.ok) {
          warnings.push(
            `The injected script did not finish cleanly (${scriptResult.error ?? 'unknown error'}). The page was read as it stood.`,
          );
        }
        if (options.waitFor && waitSatisfied === false) {
          warnings.push(
            'The wait-for condition was not met within its timeout, so the page was read as it stood.',
          );
        }
        engine = 'browser';
        finalUrl = rendered.finalUrl;
        status = rendered.status;
        rawHtml = rendered.html;
        actionResults = rendered.actionResults;
        if (rendered.actionResults) {
          for (const action of rendered.actionResults) {
            if (!action.ok) {
              warnings.push(
                `A browser action did not complete: ${action.type}${action.error ? ` (${action.error})` : ''}. The page was read as it stood after the actions that did run.`,
              );
            }
          }
        }
        if (options.includeScreenshot === true) {
          if (typeof rendered.screenshot === 'string') {
            const bytes = Buffer.from(rendered.screenshot, 'base64').length;
            if (bytes <= MAX_SCREENSHOT_BYTES) {
              screenshot = rendered.screenshot;
              screenshotBytes = bytes;
            } else {
              warnings.push(
                'The screenshot was larger than the 2 MB limit for a scrape result, so it was left out.',
              );
            }
          } else {
            warnings.push('The browser did not return a screenshot for this page.');
          }
        }
        if (options.privacyMode && rendered.requests) {
          networkLog.push(...browserLogEntries(rendered.requests, rendered.finalUrl, true));
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        warnings.push(
          `The browser run asked for by this scrape failed, so the page was read with a plain fetch instead. Renderer said: ${detail}`,
        );
        extracted = null;
      }
    }

    if (!extracted) {
      // Retry rounds: 429 and 5xx answers (or the caller's own status
      // list), retryable blocks when asked, and network failures are
      // retried with backoff that honours Retry-After. Caller proxies
      // rotate one per attempt, so a round through the list is the
      // default attempt count when proxies are given.
      const maxAttempts =
        options.retry?.maxAttempts ?? (proxies.length > 0 ? proxies.length : options.retry ? 3 : 1);
      const baseDelayMs = options.retry?.baseDelayMs ?? 500;
      const maxDelayMs = options.retry?.maxDelayMs ?? 10_000;
      const retryOnStatus = new Set(options.retry?.retryOnStatus ?? [429, 500, 502, 503, 504]);
      let fetched: FetchedBytes | null = null;
      let lastError: unknown = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const proxyIndex = proxies.length > 0 ? (attempt - 1) % proxies.length : null;
        const attemptStarted = Date.now();
        try {
          const candidate = await fetchGuardedBytes(
            startUrl.toString(),
            this.config,
            process.env,
            fetchTrace,
            {
              headers: callerHeaders,
              cookies: callerCookies,
              userAgent,
              referer,
              locale,
              proxy: proxyIndex === null ? undefined : proxies[proxyIndex],
              conditional:
                cacheMode === 'freshness' && cacheEntry
                  ? { etag: cacheEntry.etag, lastModified: cacheEntry.lastModified }
                  : undefined,
            },
          );
          const candidateText = decodeBody(candidate.bytes, candidate.contentType);
          const candidateBlock = detectBlock({
            status: candidate.status,
            headers: candidate.headers,
            bodyText: candidateText,
          });
          const stat: AttemptStat = {
            attempt,
            status: candidate.status,
            durationMs: Date.now() - attemptStarted,
            proxyIndex,
            outcome: 'response',
            ...(candidateBlock ? { blockReason: candidateBlock.reason } : {}),
          };
          attempts.push(stat);
          fetched = candidate;
          const retryable =
            retryOnStatus.has(candidate.status) ||
            (options.retry?.retryOnBlock === true && candidateBlock?.retryable === true);
          if (!retryable || attempt === maxAttempts) break;
          const delay =
            retryAfterMs(candidate.headers, maxDelayMs) ??
            backoffMs(attempt, baseDelayMs, maxDelayMs);
          stat.delayBeforeNextMs = delay;
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        } catch (error) {
          lastError = error;
          attempts.push({
            attempt,
            status: null,
            durationMs: Date.now() - attemptStarted,
            proxyIndex,
            outcome: 'error',
          });
          const code = error instanceof ScrapeError ? error.code : '';
          const retryableError =
            code === 'FETCH_FAILED' || (proxies.length > 0 && code === 'BLOCKED_ADDRESS');
          if (!retryableError || attempt === maxAttempts) throw error;
          const delay = backoffMs(attempt, baseDelayMs, maxDelayMs);
          const stat = attempts[attempts.length - 1] as AttemptStat;
          stat.delayBeforeNextMs = delay;
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
      if (!fetched) throw lastError ?? new ScrapeError('FETCH_FAILED', 'The page could not be fetched. Try again.', 502);
      // Freshness revalidation: the origin confirmed the cached copy
      // is still current, so it is served with the attempt recorded.
      if (fetched.status === 304 && cacheEntry) {
        const hit = structuredClone(cacheEntry.internal);
        hit.result.cache = {
          mode: cacheMode,
          hit: true,
          revalidated: true,
          ageMs: Date.now() - cacheEntry.storedAt,
          ...(cacheEntry.etag ? { etag: cacheEntry.etag } : {}),
        };
        hit.result.attempts = attempts;
        hit.result.fetchTimeMs = Date.now() - startedAt;
        return hit;
      }
      responseHeaders = fetched.headers;
      responseContentType = fetched.contentType;
      fetchedEtag = fetched.etag;
      fetchedLastModified = fetched.lastModified;
      // A media file is not a page: it goes down the transcription
      // path (or is refused plainly when no provider is configured)
      // and never reaches the page cleaner.
      const mediaKind = mediaKindOf(fetched.contentType, fetched.finalUrl);
      if (mediaKind) {
        return this.transcribeScrape({
          rawUrl,
          fetched,
          kind: mediaKind,
          startedAt,
          warnings,
          options,
          networkLog,
        });
      }
      // A file is not a page either: a PDF, DOCX, XLSX, CSV, XML,
      // JSON or image answer goes through the parse pipeline instead
      // of the HTML cleaner. Page-shaped answers return null here and
      // continue below unchanged.
      const fileResult = await this.fileScrape({
        rawUrl,
        fetched,
        startedAt,
        warnings,
        options,
        networkLog,
        attempts,
      });
      if (fileResult) return fileResult;
      // A binary answer that is not a file the parse pipeline owns
      // (an octet-stream download, say) must not be dressed up as a
      // page of replacement characters. A success status is refused
      // plainly; an error status keeps its status and an empty body,
      // with a warning saying the body was binary.
      const baseType = fetched.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
      const binary =
        fetched.bytes.length > 0 &&
        (baseType === 'application/octet-stream' || looksBinary(fetched.bytes, fetched.contentType));
      if (binary && fetched.status < 400) {
        throw new ScrapeError(
          'UNSUPPORTED_FILE',
          `This address served a binary file${baseType ? ` (${baseType})` : ''}, not a page or a file PageGlean can read. Supported files are PDF, DOCX, XLSX, CSV, XML, JSON, HTML, plain text and images; send one of those to POST /api/parse.`,
          415,
        );
      }
      if (binary) {
        warnings.push(
          `The error response body was binary${baseType ? ` (${baseType})` : ''}, so it is not shown as markdown. The status above is the real one.`,
        );
      }
      const bodyText = binary ? '' : decodeBody(fetched.bytes, fetched.contentType);
      extracted = extractContent(bodyText, fetched.finalUrl, extractOptions);
      engine = 'fetch';
      finalUrl = fetched.finalUrl;
      status = fetched.status;
      rawHtml = bodyText;

      // An empty answer (no body, or a 204) is said plainly instead
      // of returning silent empty markdown, and there is nothing for
      // a browser render to add to it.
      const emptyResponse = fetched.bytes.length === 0 || fetched.status === 204;
      if (emptyResponse) {
        warnings.push(
          fetched.status === 204
            ? 'The address answered 204 No Content, so there is no page text to return.'
            : 'The address returned an empty body, so there is no page text to return.',
        );
      }

      // An error response (a 404 page, say) is reported as it stands.
      // Rendering it in a browser would only dress the error page up, and
      // the caller needs the real status more than a prettier error body.
      if (!emptyResponse && extracted.textLength < this.config.minTextChars && status < 400) {
        try {
          const rendered = await renderWithBrowser(fetched.finalUrl, this.config, {
            collectRequests: options.privacyMode === true,
            ...renderControls,
            script: undefined,
            waitFor: undefined,
          });
          const renderedExtract = extractContent(rendered.html, rendered.finalUrl, extractOptions);
          if (renderedExtract.textLength > extracted.textLength) {
            extracted = renderedExtract;
            rawHtml = rendered.html;
          }
          engine = 'browser';
          escalated = true;
          finalUrl = rendered.finalUrl;
          status = rendered.status;
          if (options.privacyMode && rendered.requests) {
            networkLog.push(...browserLogEntries(rendered.requests, rendered.finalUrl, false));
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          warnings.push(
            `The plain fetch returned only ${extracted.textLength} characters of text, and the browser render failed, so the result below may be incomplete. Renderer said: ${detail}`,
          );
        }
      }
    }

    const content: ExtractedContent = extracted;
    warnings.push(...content.warnings);
    if (
      content.markdown.trim() === '' &&
      status < 400 &&
      !warnings.some((warning) => warning.includes('no page text to return'))
    ) {
      warnings.push(
        'The page returned no readable text, so the markdown is empty. The page may be an empty shell or may need JavaScript the fetch did not run.',
      );
    }
    const rawTokens = estimateTokens(rawHtml);

    // The named wall, when this scrape met one. Detection only: the
    // result still carries whatever the wall page itself said.
    const block =
      detectBlock({
        status,
        headers: responseHeaders,
        bodyText: rawHtml,
        title: content.title,
      }) ?? undefined;
    if (block) warnings.push(block.detail);

    // The CAPTCHA caller-key hook: when a CAPTCHA block is detected
    // and the caller configured their own endpoint, it is notified
    // through the guarded POST with the caller's key as a bearer
    // token. PageGlean does not solve the challenge and does not
    // pretend the notification changed the page; the report says
    // exactly what happened.
    let captchaHook: CaptchaHookReport | undefined;
    if (options.captchaHook) {
      if (block?.reason === 'captcha-challenge') {
        try {
          const delivered = await postGuardedJson(
            options.captchaHook.webhookUrl,
            JSON.stringify({
              event: 'captcha_detected',
              url: finalUrl,
              reason: block.reason,
              vendor: block.vendor,
              status,
            }),
            options.captchaHook.callerKey
              ? { authorization: `Bearer ${options.captchaHook.callerKey}` }
              : {},
            this.config,
          );
          captchaHook = {
            configured: true,
            invoked: true,
            webhookStatus: delivered.status,
            detail:
              'A CAPTCHA block was detected and the caller-configured hook endpoint was notified. PageGlean does not solve CAPTCHAs; acting on the notification is the caller tooling’s job.',
          };
        } catch {
          captchaHook = {
            configured: true,
            invoked: true,
            detail:
              'A CAPTCHA block was detected, but the caller-configured hook endpoint could not be reached through the address guard. PageGlean does not solve CAPTCHAs.',
          };
        }
      } else {
        captchaHook = {
          configured: true,
          invoked: false,
          detail: 'No CAPTCHA block was detected on this scrape, so the hook was not called.',
        };
      }
    }

    // Embedded media transcription, when asked for: the transcripts
    // join the markdown before it is archived or counted, so the
    // stored snapshot and the token receipt describe the same text
    // the caller receives.
    let pageMarkdown = content.markdown;
    if (options.transcribeMedia === true) {
      const embedded = collectEmbeddedMedia(rawHtml, finalUrl);
      if (embedded.length > 0) {
        pageMarkdown += await this.transcribeEmbedded(embedded, warnings);
      }
    }

    const quality = {
      score: qualityScore(content.textLength, content.linkDensity),
      textLength: content.textLength,
      linkDensity: content.linkDensity,
      escalatedToBrowser: escalated,
    };

    // Every successful scrape is archived when a snapshot store is
    // attached. Archiving never fails a scrape: a full or unwritable
    // archive becomes a warning on the result instead.
    let snapshotId: string | undefined;
    let fetchedAt = new Date(startedAt).toISOString();
    if (this.snapshots) {
      try {
        const saved = await this.snapshots.save({
          url: finalUrl,
          requestedUrl: rawUrl,
          status,
          engine,
          qualityScore: quality.score,
          html: rawHtml,
          markdown: pageMarkdown,
          ownerKeyId: options.ownerKeyId ?? null,
        });
        if (saved) {
          snapshotId = saved.id;
          fetchedAt = saved.fetchedAt;
        } else {
          warnings.push(
            'This scrape was not saved to the snapshot archive because the archive reached its size limit. The README section on the snapshot archive says how to clear it.',
          );
        }
      } catch {
        warnings.push('This scrape could not be saved to the snapshot archive.');
      }
    }

    let markdown = pageMarkdown;
    let sources: CitationSource[] | undefined;
    if (options.format === 'citations' || options.output?.format === 'citations') {
      markdown = markdown
        .split('\n')
        .map((line) => (/^#{1,6}\s/.test(line) ? `${line} [1]` : line))
        .join('\n');
      sources = [
        {
          index: 1,
          url: finalUrl,
          title: content.title,
          fetchedAt,
          ...(snapshotId ? { snapshotId } : {}),
        },
      ];
    }

    // Output shaping: fit variant, token budget, chunks and the
    // export body. The budget applies to the markdown returned, so
    // the receipt below counts what the caller actually receives.
    let fit: string | undefined;
    if (options.output?.fitMarkdown) fit = fitMarkdown(markdown);
    let truncated = false;
    const budget = options.output?.tokenBudget;
    if (budget) {
      if (estimateTokens(markdown) > budget.maxTokens) {
        if ((budget.mode ?? 'truncate') === 'reject') {
          throw new ScrapeError(
            'TOKEN_BUDGET_EXCEEDED',
            `The markdown for this page is about ${estimateTokens(markdown)} tokens, over the ${budget.maxTokens} token budget, and the budget mode is reject. Raise the budget, narrow the page with target selectors, or use truncate mode.`,
            413,
          );
        }
        const cut = truncateToTokenBudget(markdown, budget.maxTokens);
        markdown = cut.markdown;
        truncated = cut.truncated;
        if (fit) fit = truncateToTokenBudget(fit, budget.maxTokens).markdown;
        warnings.push(
          `The markdown was truncated to the ${budget.maxTokens} token budget. The snapshot archive keeps the full page.`,
        );
      }
    }
    let chunks: MarkdownChunk[] | undefined;
    if (options.output?.chunking) {
      chunks = chunkMarkdown(
        fit ?? markdown,
        options.output.chunking === true ? {} : options.output.chunking,
      );
    }
    let shaped: ShapedOutput | undefined;
    const outputFormat = options.output?.format;
    if (outputFormat && outputFormat !== 'markdown') {
      shaped = shapeOutput(outputFormat, {
        url: rawUrl,
        finalUrl,
        status,
        title: content.title,
        description: content.description,
        markdown,
        links: content.links,
        fetchedAt,
        rawHtml,
        contentType: responseContentType,
      });
    }

    // Embeddings, when asked for: the vectors come from the
    // configured endpoint or not at all. A failure lands in the
    // warnings, never as invented numbers.
    let embeddings: EmbeddingsBlock | undefined;
    if (options.includeEmbeddings) {
      if (!embeddingsConfigured(this.config)) {
        warnings.push(EMBEDDINGS_NOT_CONFIGURED_MESSAGE);
      } else {
        try {
          embeddings = await embeddingsForText(this.config, markdown);
        } catch (error) {
          warnings.push(
            error instanceof EmbeddingsError
              ? error.message
              : 'Embeddings were asked for, but the embeddings call failed.',
          );
        }
      }
    }

    // The token receipt measures the markdown actually returned, so it
    // is counted again after any citation markers were appended.
    const finalMarkdownTokens = estimateTokens(markdown);
    const result: ScrapeResult = {
      url: rawUrl,
      finalUrl,
      status,
      title: content.title,
      description: content.description,
      markdown,
      links: content.links,
      engine,
      quality,
      tokens: {
        rawHtml: rawTokens,
        markdown: finalMarkdownTokens,
        savedPercent:
          rawTokens > 0 ? Math.round((1 - finalMarkdownTokens / rawTokens) * 1000) / 10 : 0,
      },
      fetchTimeMs: Date.now() - startedAt,
      warnings,
      ...(snapshotId ? { snapshotId } : {}),
      ...(screenshot ? { screenshot, screenshotBytes } : {}),
      ...(actionResults ? { actionResults } : {}),
      ...(options.privacyMode ? { networkLog } : {}),
      ...(sources ? { sources } : {}),
      ...(embeddings ? { embeddings } : {}),
      ...(options.includeHtml
        ? {
            html: rawHtml.slice(0, MAX_RETURNED_HTML_CHARS),
            ...(rawHtml.length > MAX_RETURNED_HTML_CHARS ? { htmlTruncated: true } : {}),
          }
        : {}),
      ...(fit !== undefined ? { fitMarkdown: fit } : {}),
      ...(chunks ? { chunks } : {}),
      ...(shaped ? { output: shaped } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(block ? { block } : {}),
      ...(options.retry || proxies.length > 0 || attempts.length > 1 ? { attempts } : {}),
      ...(options.cache
        ? {
            cache: {
              mode: cacheMode,
              hit: false,
              ...(fetchedEtag ? { etag: fetchedEtag } : {}),
            } satisfies CacheReport,
          }
        : {}),
      ...(scriptResult ? { scriptResult } : {}),
      ...(waitSatisfied !== undefined ? { waitSatisfied } : {}),
      ...(captchaHook ? { captchaHook } : {}),
    };

    const internal: ScrapeInternal = {
      result,
      html: rawHtml,
      linkAnchors: content.linkAnchors,
    };
    if (cacheable && status >= 200 && status < 400 && !block) {
      this.cache.set(cacheKey, {
        internal: structuredClone(internal),
        etag: fetchedEtag,
        lastModified: fetchedLastModified,
        storedAt: Date.now(),
      });
    }
    return internal;
  }
}
