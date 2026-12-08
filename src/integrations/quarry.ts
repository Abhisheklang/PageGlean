import { appendFile, readFile } from 'node:fs/promises';

// The handoff to Quarry, a separate project: a small search engine
// that indexes a file of crawled pages. Quarry reads its pages from
// data/pages.jsonl, one JSON object per line, each object holding
// exactly five string fields: url, source, title, headings and text.
// This module turns PageGlean results (job pages and stored
// snapshots) into records of exactly that shape, so the operator can
// feed a crawl or a set of scrapes into a Quarry index with Quarry's
// own build step:
//
//   node src/build-index.ts        (run inside the Quarry checkout)
//
// PageGlean does not index anything itself and does not call Quarry's
// code; the integration is the file format, documented as such. The
// headings are the page's first and second level markdown headings,
// which is the pair Quarry's own crawler collects from a page's h1
// and h2 elements, and the text is the markdown with its markup
// reduced to plain words, the way Quarry's crawler stores page text.

export interface QuarryRecord {
  url: string;
  source: string;
  title: string;
  headings: string;
  text: string;
}

export function markdownToPlainText(markdown: string): string {
  const kept: string[] = [];
  let inFence = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      kept.push(line);
      continue;
    }
    if (/^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line) && line.includes('-')) {
      // A table separator row carries no words.
      continue;
    }
    kept.push(
      line
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^\s*>\s?/, '')
        .replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')
        .replaceAll('|', ' '),
    );
  }
  return kept
    .join(' ')
    .replace(/[*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function markdownHeadings(markdown: string): { title: string; headings: string } {
  const headings: string[] = [];
  let title = '';
  for (const line of markdown.split('\n')) {
    const match = /^(#{1,2})\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    const text = (match[2] as string).replace(/[*`]/g, '').trim();
    if (!text) continue;
    headings.push(text);
    if (!title && match[1] === '#') title = text;
  }
  return { title, headings: headings.join(' ') };
}

function sourceOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return '';
  }
}

// Builds one Quarry record from a PageGlean page: its address, the
// title the scrape found (or the page's first heading when the caller
// has none, which is the snapshot case), and its markdown.
export function quarryRecordFromPage(page: {
  url: string;
  title: string | null;
  markdown: string;
}): QuarryRecord {
  const { title, headings } = markdownHeadings(page.markdown);
  return {
    url: page.url,
    source: sourceOf(page.url),
    title: page.title ?? title,
    headings,
    text: markdownToPlainText(page.markdown),
  };
}

export function toJsonl(records: QuarryRecord[]): string {
  return records.map((record) => JSON.stringify(record)).join('\n') + (records.length ? '\n' : '');
}

// Appends records to a pages.jsonl file, skipping any whose URL is
// already in the file (Quarry's build step dedupes by URL as well;
// skipping here keeps the file from growing duplicates across
// exports). Returns how many lines were appended and how many were
// skipped as duplicates. A missing file is treated as empty.
export async function appendToPagesFile(
  file: string,
  records: QuarryRecord[],
): Promise<{ appended: number; skippedDuplicates: number }> {
  let existing = '';
  try {
    existing = await readFile(file, 'utf8');
  } catch {
    existing = '';
  }
  const seen = new Set<string>();
  for (const line of existing.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { url?: unknown };
      if (typeof parsed.url === 'string') seen.add(parsed.url);
    } catch {
      // A line Quarry would skip is not this export's problem.
    }
  }
  const fresh = records.filter((record) => !seen.has(record.url));
  if (fresh.length > 0) {
    const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
    await appendFile(file, prefix + toJsonl(fresh), 'utf8');
  }
  return { appended: fresh.length, skippedDuplicates: records.length - fresh.length };
}
