import * as cheerio from 'cheerio';
import { extractContent } from '../clean/convert.js';
import { ScrapeError } from '../guard/errors.js';
import { markdownTable, parseDocx, parseXlsx } from './office.js';
import {
  VISION_NOT_CONFIGURED_MESSAGE,
  visionHookFor,
  type CallerVision,
  type VisionHook,
  type VisionMode,
} from './vision.js';
import { parseXml, xmlText, xmlToData, type XmlElement } from './xml.js';
import { isZip, readZip } from './zip.js';
import { decodeBody } from '../net/decode.js';

// File parsing: an uploaded file becomes clean markdown, plus plain
// structured data where the format carries it (CSV, JSON, XML and
// spreadsheet cells). Supported inputs: PDF (text layer, with an OCR
// hook for scans), DOCX, XLSX, CSV, XML, JSON, HTML (a file or raw
// HTML sent as the body), plain text, and images through the OCR or
// caption hook in vision.ts. The file is held in memory for the
// length of the request and nothing is written to disk or kept after
// the response.
//
// PDF text comes from the file's text layer, read with pdfjs-dist (the
// Mozilla PDF reader library). Text items are grouped into lines by
// their position on the page, and a run of lines whose items line up in
// the same columns is written as a markdown table. A PDF with no text
// layer (a scan, usually) goes to the OCR hook when one is configured
// or the caller asked for OCR; with no hook it returns an empty
// result with a warning that says so, rather than a guess.

export type ParseFormat =
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'csv'
  | 'xml'
  | 'json'
  | 'html'
  | 'text'
  | 'image';

export interface ParseOutcome {
  format: ParseFormat;
  filename: string | null;
  title: string | null;
  markdown: string;
  pages?: number;
  // Per-page markdown for a PDF, when the caller asked for it with
  // perPage. Page numbers are the document's own, from 1.
  pageTexts?: Array<{ page: number; markdown: string }>;
  // Plain structured data where the format carries it: CSV rows as
  // objects, the parsed JSON value, the XML tree as data, workbook
  // sheets with their cell rows.
  data?: unknown;
  // Set when the OCR or caption hook produced the markdown: which
  // mode ran and which model served it, so a reader can tell read
  // text from provider-read text.
  vision?: { mode: VisionMode; model: string };
  warnings: string[];
}

export interface ParseHints {
  filename?: string;
  contentType?: string;
  // The address raw HTML came from, so relative links and images in
  // it resolve. Ignored for other formats.
  baseUrl?: string;
  // PDF pages to read, by document page number from 1. Pages outside
  // the document are named in a warning, not silently dropped.
  pages?: number[];
  // Also return the PDF markdown split per page.
  perPage?: boolean;
  // OCR for a scanned PDF or an image: true asks for it outright (and
  // fails plainly when no provider is configured), 'auto' uses the
  // hook when one exists and otherwise warns, false never calls it.
  // Images always need the hook; there is no text layer to fall back
  // to, so an image with no hook configured is the plain error.
  ocr?: boolean | 'auto';
  // For an image: read its text ('ocr', the default) or describe it
  // ('caption').
  mode?: VisionMode;
  // A caller-supplied provider key and model for this request. The
  // endpoint stays the operator's; see vision.ts.
  callerVision?: CallerVision;
  // An OCR or caption hook supplied by the embedding code, taking
  // precedence over the environment-configured provider.
  visionHook?: VisionHook;
}

const MAX_PDF_PAGES = 1000;
const MAX_CSV_ROWS = 50_000;
const MAX_CSV_COLUMNS = 256;

export function sanitizeFilename(raw: string | undefined): string | null {
  if (!raw) return null;
  const base = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
  return cleaned === '' ? null : cleaned;
}

function extensionOf(filename: string | null): string {
  if (!filename) return '';
  const dot = filename.lastIndexOf('.');
  return dot >= 0 ? filename.slice(dot).toLowerCase() : '';
}

// The image type from the file's own magic bytes, or null. The
// declared content type is not trusted for this: a PNG named .jpg is
// still sent to the provider as a PNG.
export function imageMimeType(data: Buffer): string | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 6 && /^GIF8[79]a/.test(data.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (data.length >= 2 && data.subarray(0, 2).toString('latin1') === 'BM') return 'image/bmp';
  if (data.length >= 4 && (data.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00])) || data.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a])))) return 'image/tiff';
  return null;
}

const EXTENSION_FORMATS: Record<string, ParseFormat> = {
  '.pdf': 'pdf',
  '.docx': 'docx',
  '.docm': 'docx',
  '.xlsx': 'xlsx',
  '.xlsm': 'xlsx',
  '.csv': 'csv',
  '.tsv': 'csv',
  '.xml': 'xml',
  '.rss': 'xml',
  '.atom': 'xml',
  '.json': 'json',
  '.html': 'html',
  '.htm': 'html',
  '.txt': 'text',
  '.md': 'text',
  '.markdown': 'text',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.gif': 'image',
  '.webp': 'image',
  '.bmp': 'image',
  '.tif': 'image',
  '.tiff': 'image',
};

export function detectFormat(data: Buffer, hints: ParseHints, filename: string | null): ParseFormat {
  const head = data.subarray(0, 1024).toString('latin1');
  if (head.includes('%PDF-')) return 'pdf';
  if (imageMimeType(data)) return 'image';
  const type = (hints.contentType ?? '').toLowerCase();
  const ext = extensionOf(filename);
  if (isZip(data)) {
    // A ZIP is a DOCX or XLSX by the parts inside it, whatever the
    // name says. Reading the directory here also runs the zip-bomb
    // guards before any part is trusted.
    const byName = EXTENSION_FORMATS[ext];
    if (byName === 'docx' || byName === 'xlsx') return byName;
    if (type.includes('wordprocessingml')) return 'docx';
    if (type.includes('spreadsheetml')) return 'xlsx';
    const parts = readZip(data);
    if (parts.has('word/document.xml')) return 'docx';
    if (parts.has('xl/workbook.xml')) return 'xlsx';
    throw new ScrapeError(
      'UNSUPPORTED_FILE',
      'That ZIP archive is not a Word or Excel file: it holds neither word/document.xml nor xl/workbook.xml. Send a DOCX or XLSX, or one of the other supported types: PDF, CSV, XML, JSON, HTML, plain text, or an image.',
      415,
    );
  }
  if (type.includes('application/pdf')) return 'pdf';
  if (type.includes('wordprocessingml')) return 'docx';
  if (type.includes('spreadsheetml')) return 'xlsx';
  // JSON served as text/html is still JSON, the same way a PDF
  // served as text/html is still a PDF above: a body that parses
  // whole as JSON and starts with a brace or bracket is not a page.
  const jsonSniff = head.replace(/^\uFEFF/, '').trimStart();
  if ((jsonSniff.startsWith('{') || jsonSniff.startsWith('[')) && !head.includes('\u0000')) {
    try {
      JSON.parse(decodeBody(data, hints.contentType ?? ''));
      return 'json';
    } catch {
      // Not JSON after all; the declared type below decides.
    }
  }
  if (type.includes('text/html') || type.includes('application/xhtml+xml')) return 'html';
  if (type.includes('text/csv') || type.includes('text/tab-separated-values')) return 'csv';
  if (type.includes('application/json') || type.includes('+json')) return 'json';
  if (type.includes('application/xml') || type.includes('text/xml') || type.includes('+xml')) return 'xml';
  if (type.startsWith('image/')) return 'image';
  const byExtension = EXTENSION_FORMATS[ext];
  if (byExtension) return byExtension;
  const sniff = head.replace(/^\uFEFF/, '').trimStart();
  const sniffLower = sniff.toLowerCase();
  if (sniffLower.startsWith('<!doctype html') || sniffLower.startsWith('<html')) return 'html';
  if (sniff.startsWith('<?xml')) return 'xml';
  if ((sniff.startsWith('{') || sniff.startsWith('[')) && !head.includes('\u0000')) {
    try {
      JSON.parse(data.toString('utf8'));
      return 'json';
    } catch {
      // Not JSON after all; the text fallback below decides.
    }
  }
  if (type.startsWith('text/')) return 'text';
  if (!head.includes('\u0000')) return 'text';
  throw new ScrapeError(
    'UNSUPPORTED_FILE',
    'That file type is not supported. Send a PDF, DOCX, XLSX, CSV, XML, JSON, HTML or plain text file, or an image for OCR.',
    415,
  );
}

interface PdfItem {
  str: string;
  x: number;
  y: number;
  width: number;
}

// Groups one page's text items into lines, and lines into either plain
// text or a markdown table. Items on the same baseline (within a couple
// of PDF units) form a line; within a line, a wide horizontal gap starts
// a new cell. A run of at least two multi-cell lines with the same cell
// count is a table, and its first line becomes the header row.
function pdfPageToMarkdown(items: PdfItem[]): string {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: string[][] = [];
  let current: PdfItem[] = [];
  let currentY: number | null = null;
  const flushLine = () => {
    if (current.length === 0) return;
    const cells: string[] = [];
    let cell = '';
    let prevEnd: number | null = null;
    for (const item of current) {
      if (prevEnd !== null) {
        const gap = item.x - prevEnd;
        if (gap > 12) {
          cells.push(cell.trim());
          cell = '';
        } else if (gap > 1.5 && cell !== '' && !cell.endsWith(' ')) {
          cell += ' ';
        }
      }
      cell += item.str;
      prevEnd = item.x + item.width;
    }
    cells.push(cell.trim());
    lines.push(cells.filter((value) => value !== ''));
    current = [];
    currentY = null;
  };
  for (const item of sorted) {
    if (currentY === null || Math.abs(item.y - currentY) <= 2.5) {
      current.push(item);
      if (currentY === null) currentY = item.y;
    } else {
      flushLine();
      current.push(item);
      currentY = item.y;
    }
  }
  flushLine();

  const escapeCell = (value: string) => value.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string[];
    if (line.length >= 2) {
      // Collect the run of multi-cell lines with this cell count.
      let j = i;
      while (j < lines.length && (lines[j] as string[]).length === line.length) j += 1;
      if (j - i >= 2) {
        out.push(`| ${line.map(escapeCell).join(' | ')} |`);
        out.push(`| ${line.map(() => '---').join(' | ')} |`);
        for (let k = i + 1; k < j; k += 1) {
          out.push(`| ${(lines[k] as string[]).map(escapeCell).join(' | ')} |`);
        }
        out.push('');
        i = j;
        continue;
      }
    }
    out.push(line.join('  '));
    i += 1;
  }
  return out.join('\n').trim();
}

// pdfjs-dist is loaded on the first PDF, not at startup. Importing it
// pulls in a native canvas binary, and every process (server, CLI and
// MCP alike) paid that memory and startup cost even when no PDF was
// ever parsed. The module is cached after the first load, so later
// PDFs do not pay it again.
let pdfjsModule: Promise<typeof import('pdfjs-dist/legacy/build/pdf.mjs')> | null = null;

function loadPdfjs(): Promise<typeof import('pdfjs-dist/legacy/build/pdf.mjs')> {
  pdfjsModule ??= import('pdfjs-dist/legacy/build/pdf.mjs').catch((error: unknown) => {
    // A failed load is not cached: the next PDF tries again instead
    // of inheriting this failure for the life of the process.
    pdfjsModule = null;
    throw error;
  });
  return pdfjsModule;
}

async function parsePdf(data: Buffer, hints: ParseHints): Promise<ParseOutcome> {
  let doc;
  try {
    const { getDocument } = await loadPdfjs();
    // isEvalSupported off: parsed files are untrusted input, and the
    // text extraction below never needs pdf.js to evaluate code.
    doc = await getDocument({ data: new Uint8Array(data), verbosity: 0, isEvalSupported: false }).promise;
  } catch {
    throw new ScrapeError(
      'PARSE_FAILED',
      'The PDF could not be read. The file may be damaged, or it may need a password, which PageGlean does not ask for.',
      422,
    );
  }
  const warnings: string[] = [];
  const pageCount = Math.min(doc.numPages, MAX_PDF_PAGES);
  if (doc.numPages > MAX_PDF_PAGES) {
    warnings.push(
      `The PDF has ${doc.numPages} pages. Only the first ${MAX_PDF_PAGES} were read.`,
    );
  }
  // The pages to read: the caller's selection, or every page up to
  // the cap. A selected page the document does not have is named in
  // a warning so the caller learns their selection was off.
  let wanted: number[];
  if (hints.pages && hints.pages.length > 0) {
    const unique = [...new Set(hints.pages)].sort((a, b) => a - b);
    const outside = unique.filter((page) => page < 1 || page > doc.numPages);
    if (outside.length > 0) {
      warnings.push(
        `Page${outside.length === 1 ? '' : 's'} ${outside.join(', ')} ${outside.length === 1 ? 'is' : 'are'} outside this PDF, which has ${doc.numPages} page${doc.numPages === 1 ? '' : 's'}, and ${outside.length === 1 ? 'was' : 'were'} skipped.`,
      );
    }
    wanted = unique.filter((page) => page >= 1 && page <= pageCount);
  } else {
    wanted = Array.from({ length: pageCount }, (_, index) => index + 1);
  }
  const pageTexts: Array<{ page: number; markdown: string }> = [];
  try {
    for (const pageNo of wanted) {
      const page = await doc.getPage(pageNo);
      const content = await page.getTextContent();
      const items: PdfItem[] = [];
      for (const item of content.items) {
        const textItem = item as { str?: string; transform?: number[]; width?: number };
        if (typeof textItem.str !== 'string' || !textItem.transform) continue;
        // pdfjs inserts whitespace-only items spanning the gap between
        // two text runs. They carry no words, and the gap they span is
        // already in the positions of the runs around them, so they are
        // dropped; cell breaks are worked out from positions alone.
        if (textItem.str.trim() === '') continue;
        items.push({
          str: textItem.str,
          x: textItem.transform[4] ?? 0,
          y: textItem.transform[5] ?? 0,
          width: textItem.width ?? 0,
        });
      }
      pageTexts.push({ page: pageNo, markdown: pdfPageToMarkdown(items) });
    }
  } catch {
    throw new ScrapeError(
      'PARSE_FAILED',
      'The PDF could not be read. The file may be damaged, or it may need a password, which PageGlean does not ask for.',
      422,
    );
  }
  let title: string | null = null;
  try {
    const metadata = await doc.getMetadata();
    const info = metadata.info as { Title?: string } | undefined;
    if (info?.Title && info.Title.trim() !== '') title = info.Title.trim();
  } catch {
    // Metadata is a bonus; a PDF without it still parses.
  }
  let markdown = pageTexts
    .map((entry) => entry.markdown)
    .filter((text) => text !== '')
    .join('\n\n');
  let vision: ParseOutcome['vision'];
  if (markdown === '' && hints.ocr !== false) {
    // No text layer: a scan. The OCR hook gets the whole file when
    // one is configured, or when the caller asked outright, in which
    // case a missing provider is the plain configuration error.
    const hook = hints.visionHook ?? visionHookFor(hints.callerVision);
    if (hook) {
      try {
        const read = await hook(data, 'application/pdf', 'ocr');
        if (read.text !== '') {
          markdown = read.text;
          vision = { mode: 'ocr', model: read.model };
          warnings.push(
            `The PDF has no text layer, so its text was read by the OCR provider (model ${read.model}). Check numbers and names against the original.`,
          );
        } else {
          warnings.push('The OCR provider read no text from this PDF.');
        }
      } catch (error) {
        if (hints.ocr === true) throw error;
        warnings.push(
          `The PDF has no text layer and OCR could not read it: ${error instanceof Error ? error.message : 'the provider call failed'}`,
        );
      }
    } else if (hints.ocr === true) {
      throw new ScrapeError('OCR_NOT_CONFIGURED', VISION_NOT_CONFIGURED_MESSAGE, 501);
    } else {
      warnings.push(
        'No text was found in the PDF. PageGlean reads the text layer of a PDF, and this file appears to have none, as a scanned document often does not. Configure an OCR provider (PAGEGLEAN_OCR_BASE_URL, PAGEGLEAN_OCR_API_KEY, PAGEGLEAN_OCR_MODEL) or send a caller key to have scans read.',
      );
    }
  } else if (markdown === '') {
    warnings.push(
      'No text was found in the PDF. PageGlean reads the text layer of a PDF, and this file appears to have none, as a scanned document often does not.',
    );
  }
  return {
    format: 'pdf',
    filename: null,
    title,
    markdown,
    pages: doc.numPages,
    ...(hints.perPage ? { pageTexts } : {}),
    ...(vision ? { vision } : {}),
    warnings,
  };
}

// --- CSV ----------------------------------------------------------------

export interface CsvData {
  delimiter: string;
  headers: string[];
  rows: Array<Record<string, string>>;
  table: string[][];
}

// A CSV reader for the ordinary RFC 4180 shape: quoted fields may
// hold the delimiter, doubled quotes and newlines. The delimiter is
// sniffed from the first line among comma, semicolon, tab and pipe,
// the four spreadsheet exports actually use.
export function parseCsv(text: string): CsvData {
  const source = text.replace(/^\uFEFF/, '');
  const firstLine = source.split(/\r\n|\n|\r/, 1)[0] ?? '';
  let delimiter = ',';
  let bestCount = 0;
  for (const candidate of [',', ';', '\t', '|']) {
    const count = firstLine.split(candidate).length - 1;
    if (count > bestCount) {
      bestCount = count;
      delimiter = candidate;
    }
  }
  const table: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const pushField = (): void => {
    row.push(field);
    field = '';
  };
  const pushRow = (): void => {
    pushField();
    if (row.length > MAX_CSV_COLUMNS) {
      throw new ScrapeError('PARSE_FAILED', `A CSV row holds more than ${MAX_CSV_COLUMNS} columns, so PageGlean will not read the file.`, 422);
    }
    if (row.some((cell) => cell.trim() !== '')) table.push(row);
    row = [];
    if (table.length > MAX_CSV_ROWS) {
      throw new ScrapeError('PARSE_FAILED', `The CSV holds more than ${MAX_CSV_ROWS} rows, so PageGlean will not read the file. Split it into smaller files.`, 422);
    }
  };
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i] as string;
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field === '') {
      quoted = true;
    } else if (char === delimiter) {
      pushField();
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[i + 1] === '\n') i += 1;
      pushRow();
    } else {
      field += char;
    }
  }
  if (quoted) {
    throw new ScrapeError('PARSE_FAILED', 'The CSV has a quoted field that is never closed, so the file could not be read.', 422);
  }
  if (field !== '' || row.length > 0) pushRow();
  const headers = (table[0] ?? []).map((header, index) => header.trim() || `column${index + 1}`);
  const rows = table.slice(1).map((cells) => {
    const record: Record<string, string> = {};
    headers.forEach((header, index) => {
      record[header] = cells[index] ?? '';
    });
    return record;
  });
  return { delimiter, headers, rows, table };
}

// --- JSON and XML rendering ----------------------------------------------

function jsonToMarkdown(value: unknown, depth = 0): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return '(empty list)';
    if (value.every((item) => item !== null && typeof item === 'object' && !Array.isArray(item))) {
      const keys: string[] = [];
      for (const item of value as Array<Record<string, unknown>>) {
        for (const key of Object.keys(item)) if (!keys.includes(key)) keys.push(key);
      }
      if (keys.length > 0 && keys.length <= 20) {
        const rows = [
          keys,
          ...(value as Array<Record<string, unknown>>).map((item) =>
            keys.map((key) => {
              const cell = item[key];
              return cell === null || cell === undefined
                ? ''
                : typeof cell === 'object'
                  ? JSON.stringify(cell)
                  : String(cell);
            }),
          ),
        ];
        return markdownTable(rows);
      }
    }
    return value
      .map((item) => {
        const rendered = jsonToMarkdown(item, depth + 1);
        return rendered.includes('\n')
          ? `- ${rendered.replace(/\n/g, '\n  ')}`
          : `- ${rendered}`;
      })
      .join('\n');
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '(empty object)';
    if (entries.every(([, inner]) => inner === null || typeof inner !== 'object')) {
      return markdownTable([
        ['Field', 'Value'],
        ...entries.map(([key, inner]) => [key, inner === null ? '' : String(inner)]),
      ]);
    }
    return entries
      .map(([key, inner]) => {
        const heading = `${'#'.repeat(Math.min(6, depth + 2))} ${key}`;
        return `${heading}\n\n${jsonToMarkdown(inner, depth + 1)}`;
      })
      .join('\n\n');
  }
  return value === null ? '' : String(value);
}

function xmlToMarkdown(root: XmlElement): string {
  const lines: string[] = [];
  const walk = (element: XmlElement, depth: number): void => {
    const text = element.text.replace(/\s+/g, ' ').trim();
    const attrs = Object.entries(element.attrs)
      .map(([name, value]) => `${name}="${value}"`)
      .join(' ');
    const label = attrs ? `${element.local} (${attrs})` : element.local;
    if (element.children.length === 0) {
      lines.push(`${'  '.repeat(depth)}- **${label}**: ${text}`);
      return;
    }
    lines.push(`${'  '.repeat(depth)}- **${label}**${text ? `: ${text}` : ''}`);
    for (const child of element.children) walk(child, depth + 1);
  };
  walk(root, 0);
  return lines.join('\n');
}

function titleFromFilename(filename: string | null): string | null {
  return filename !== null ? filename.replace(/\.[^.]*$/, '') || null : null;
}

// Raw HTML through the same cleaning pipeline a fetched page gets,
// with the address it came from so relative links resolve. This is
// the raw-HTML input: a caller who already holds the markup does not
// need PageGlean to fetch it again.
export function parseRawHtml(html: string, baseUrl = ''): ParseOutcome {
  let markup = html;
  if (baseUrl) {
    // Resolve relative links and images against the address the
    // markup came from, so the markdown stands on its own. The
    // fetched-page pipeline keeps hrefs as written and resolves the
    // separate links list; raw input has no separate list.
    const $ = cheerio.load(html);
    $('a[href], img[src], source[src]').each((_, element) => {
      const $element = $(element);
      for (const attr of ['href', 'src'] as const) {
        const value = $element.attr(attr);
        if (!value || /^(https?:|mailto:|tel:|data:|#)/i.test(value)) continue;
        try {
          $element.attr(attr, new URL(value, baseUrl).toString());
        } catch {
          // A malformed address stays as written.
        }
      }
    });
    markup = $.html();
  }
  const extracted = extractContent(markup, baseUrl);
  return {
    format: 'html',
    filename: null,
    title: extracted.title,
    markdown: extracted.markdown,
    warnings: [],
  };
}

export async function parseFile(data: Buffer, hints: ParseHints): Promise<ParseOutcome> {
  if (data.length === 0) {
    throw new ScrapeError('EMPTY_FILE', 'The uploaded file is empty. Send a file with content in it.');
  }
  const filename = sanitizeFilename(hints.filename);
  const format = detectFormat(data, hints, filename);

  if (format === 'pdf') {
    const outcome = await parsePdf(data, hints);
    return { ...outcome, filename };
  }
  if (format === 'docx' || format === 'xlsx') {
    const outcome = format === 'docx' ? parseDocx(data) : parseXlsx(data);
    return {
      format,
      filename,
      title: outcome.title ?? titleFromFilename(filename),
      markdown: outcome.markdown,
      ...(outcome.data !== undefined ? { data: outcome.data } : {}),
      warnings: outcome.warnings,
    };
  }
  if (format === 'image') {
    const mode: VisionMode = hints.mode ?? 'ocr';
    const hook = hints.visionHook ?? visionHookFor(hints.callerVision);
    if (!hook) {
      throw new ScrapeError('OCR_NOT_CONFIGURED', VISION_NOT_CONFIGURED_MESSAGE, 501);
    }
    const mime = imageMimeType(data) ?? 'image/png';
    const read = await hook(data, mime, mode);
    return {
      format,
      filename,
      title: titleFromFilename(filename),
      markdown: read.text,
      vision: { mode, model: read.model },
      warnings:
        read.text === ''
          ? [`The ${mode === 'ocr' ? 'OCR' : 'caption'} provider returned no text for this image.`]
          : [],
    };
  }
  if (format === 'html') {
    const outcome = parseRawHtml(decodeBody(data, hints.contentType ?? ''), hints.baseUrl ?? '');
    return { ...outcome, filename };
  }
  const text = decodeBody(data, hints.contentType ?? '');
  if (format === 'csv') {
    const csv = parseCsv(text);
    return {
      format,
      filename,
      title: titleFromFilename(filename),
      markdown: markdownTable(csv.table),
      data: { delimiter: csv.delimiter, headers: csv.headers, rows: csv.rows },
      warnings: csv.table.length <= 1 ? ['The CSV holds a header row and no data rows.'] : [],
    };
  }
  if (format === 'json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
      throw new ScrapeError('PARSE_FAILED', 'The file is named as JSON but does not parse as JSON. Check it for a trailing comma or an unquoted key.', 422);
    }
    const title =
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).title === 'string'
        ? ((parsed as Record<string, unknown>).title as string)
        : titleFromFilename(filename);
    return {
      format,
      filename,
      title,
      markdown: jsonToMarkdown(parsed),
      data: parsed,
      warnings: [],
    };
  }
  if (format === 'xml') {
    const root = parseXml(text);
    const data = { [root.local]: xmlToData(root) };
    const channelTitle =
      root.local === 'rss' || root.local === 'feed'
        ? xmlText(root).trim().split('\n')[0]?.trim() || null
        : null;
    return {
      format,
      filename,
      title: channelTitle ?? titleFromFilename(filename),
      markdown: xmlToMarkdown(root),
      data,
      warnings: [],
    };
  }
  const plain = text.replace(/\r\n/g, '\n').trim();
  return { format, filename, title: titleFromFilename(filename), markdown: plain, warnings: [] };
}
