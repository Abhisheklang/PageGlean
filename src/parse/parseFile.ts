import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { extractContent } from '../clean/convert.js';
import { ScrapeError } from '../guard/errors.js';

// File parsing: an uploaded PDF, HTML file or plain text file becomes
// clean markdown. The file is held in memory for the length of the
// request and nothing is written to disk or kept after the response.
//
// PDF text comes from the file's text layer, read with pdfjs-dist (the
// Mozilla PDF reader library). Text items are grouped into lines by
// their position on the page, and a run of lines whose items line up in
// the same columns is written as a markdown table. A PDF with no text
// layer (a scan, usually) returns an empty result with a warning that
// says so, rather than a guess at the content.

export type ParseFormat = 'pdf' | 'html' | 'text';

export interface ParseOutcome {
  format: ParseFormat;
  filename: string | null;
  title: string | null;
  markdown: string;
  pages?: number;
  warnings: string[];
}

export interface ParseHints {
  filename?: string;
  contentType?: string;
}

const MAX_PDF_PAGES = 1000;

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

export function detectFormat(data: Buffer, hints: ParseHints, filename: string | null): ParseFormat {
  const head = data.subarray(0, 1024).toString('latin1');
  if (head.includes('%PDF-')) return 'pdf';
  const type = (hints.contentType ?? '').toLowerCase();
  if (type.includes('application/pdf')) return 'pdf';
  if (type.includes('text/html') || type.includes('application/xhtml+xml')) return 'html';
  const ext = extensionOf(filename);
  if (ext === '.pdf') return 'pdf';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.txt' || ext === '.md' || ext === '.markdown') return 'text';
  if (type.startsWith('text/')) return 'text';
  const sniff = head.replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (sniff.startsWith('<!doctype html') || sniff.startsWith('<html')) return 'html';
  if (!head.includes('\u0000')) return 'text';
  throw new ScrapeError(
    'UNSUPPORTED_FILE',
    'That file type is not supported. Send a PDF, an HTML file, or a plain text file.',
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

async function parsePdf(data: Buffer): Promise<ParseOutcome> {
  let doc;
  try {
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
  const pageTexts: string[] = [];
  try {
    for (let pageNo = 1; pageNo <= pageCount; pageNo += 1) {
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
      pageTexts.push(pdfPageToMarkdown(items));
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
  const markdown = pageTexts.filter((text) => text !== '').join('\n\n');
  if (markdown === '') {
    warnings.push(
      'No text was found in the PDF. PageGlean reads the text layer of a PDF, and this file appears to have none, as a scanned document often does not.',
    );
  }
  return { format: 'pdf', filename: null, title, markdown, pages: doc.numPages, warnings };
}

export async function parseFile(data: Buffer, hints: ParseHints): Promise<ParseOutcome> {
  if (data.length === 0) {
    throw new ScrapeError('EMPTY_FILE', 'The uploaded file is empty. Send a file with content in it.');
  }
  const filename = sanitizeFilename(hints.filename);
  const format = detectFormat(data, hints, filename);

  if (format === 'pdf') {
    const outcome = await parsePdf(data);
    return { ...outcome, filename };
  }
  if (format === 'html') {
    const extracted = extractContent(data.toString('utf8'), '');
    return {
      format,
      filename,
      title: extracted.title,
      markdown: extracted.markdown,
      warnings: [],
    };
  }
  const text = data.toString('utf8').replace(/\r\n/g, '\n').trim();
  const title =
    filename !== null ? filename.replace(/\.[^.]*$/, '') || null : null;
  return { format, filename, title, markdown: text, warnings: [] };
}
