import type { AppConfig } from '../config.js';
import { ScrapeError } from '../guard/errors.js';
import { fetchGuardedBytes, type FetchedBytes } from '../net/httpClient.js';
import { detectFormat, parseFile, type ParseHints, type ParseOutcome } from './parseFile.js';

// Remote files through the parse pipeline: a PDF, DOCX, XLSX, CSV,
// XML, JSON or image at a URL is fetched through the same guarded
// fetcher as a page (address guard, redirect checks, body cap) and
// then parsed by parseFile, so a remote PDF gets the document
// treatment instead of being fed to the HTML cleaner as bytes.
//
// parseFetchedFile is the seam for the scrape pipeline: hand it the
// bytes a scrape already fetched and it answers with the parse
// outcome when the response is a file, or null when it is a page the
// HTML cleaner should handle.

export interface RemoteParseOutcome extends ParseOutcome {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
}

type FetchBytesFn = (url: string, config: AppConfig) => Promise<FetchedBytes>;

function filenameFromUrl(rawUrl: string): string | undefined {
  try {
    const base = new URL(rawUrl).pathname.split('/').filter(Boolean).pop();
    return base ? decodeURIComponent(base) : undefined;
  } catch {
    return undefined;
  }
}

// Whether fetched bytes are a file the parse pipeline owns, as
// opposed to an HTML page. Detection failures (a ZIP that is not an
// Office file, say) answer null here so the scrape pipeline keeps
// its own error; the parse endpoint reports them by name.
export function looksLikeFile(data: Buffer, contentType: string, finalUrl: string): boolean {
  try {
    const format = detectFormat(
      data,
      { contentType, filename: filenameFromUrl(finalUrl) },
      filenameFromUrl(finalUrl) ?? null,
    );
    return format !== 'html' && format !== 'text';
  } catch {
    return false;
  }
}

export async function parseFetchedFile(
  fetched: FetchedBytes,
  hints: ParseHints = {},
): Promise<ParseOutcome | null> {
  if (!looksLikeFile(fetched.bytes, fetched.contentType, fetched.finalUrl)) return null;
  return parseFile(fetched.bytes, {
    filename: filenameFromUrl(fetched.finalUrl),
    contentType: fetched.contentType,
    baseUrl: fetched.finalUrl,
    ...hints,
  });
}

export async function parseRemoteUrl(
  url: string,
  config: AppConfig,
  hints: ParseHints = {},
  fetchBytes: FetchBytesFn = fetchGuardedBytes,
): Promise<RemoteParseOutcome> {
  const fetched = await fetchBytes(url, config);
  if (fetched.status >= 400) {
    throw new ScrapeError(
      'FETCH_FAILED',
      `The file address answered HTTP ${fetched.status}, so there was no file to parse.`,
      502,
    );
  }
  if (fetched.bytes.length > config.parseMaxBytes) {
    throw new ScrapeError(
      'PAYLOAD_TOO_LARGE',
      `The remote file is ${fetched.bytes.length} bytes, more than the parse limit of ${config.parseMaxBytes} bytes.`,
      413,
    );
  }
  const outcome = await parseFile(fetched.bytes, {
    filename: filenameFromUrl(fetched.finalUrl),
    contentType: fetched.contentType,
    baseUrl: fetched.finalUrl,
    ...hints,
  });
  return {
    ...outcome,
    url,
    finalUrl: fetched.finalUrl,
    status: fetched.status,
    contentType: fetched.contentType,
  };
}
