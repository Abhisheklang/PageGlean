import { randomUUID } from 'node:crypto';
import { estimateTokens } from './tokens.js';
import type { Chunking, OutputFormat } from '../scrape/options.js';

// Output shaping over finished markdown: a pruned fit variant, chunks
// with overlap for embedding and retrieval pipelines, a token budget,
// and the export formats (frontmatter, plain text, CSV, XML, WARC).
// All of it is deterministic text work over the markdown the cleaner
// already produced; nothing here fetches or invents content.

export interface MarkdownChunk {
  index: number;
  text: string;
  headingPath: string[];
  charCount: number;
  tokenEstimate: number;
}

export interface ShapedOutput {
  format: OutputFormat;
  contentType: string;
  body: string;
}

const BOILERPLATE_LINE =
  /^(share|tweet|pin it|follow us|sign up|subscribe|log in|sign in|read more|load more|advertisement|sponsored|cookie|privacy policy|terms of (use|service)|all rights reserved|copyright)\b/i;

// The fit variant: the same markdown with the blocks that carry no
// reading value taken out. A block goes when it is mostly link text,
// when it is a short boilerplate line, or when it repeats an earlier
// block word for word. Headings, code fences, tables and lists with
// real text stay, and a heading whose section emptied out goes too.
// This is pruning, not summarising: every surviving word is the
// page's own.
export function fitMarkdown(markdown: string): string {
  const blocks = markdown.split(/\n{2,}/);
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of blocks) {
    const block = raw.trim();
    if (block === '') continue;
    const key = block.toLowerCase().replace(/\s+/g, ' ');
    if (seen.has(key)) continue;
    seen.add(key);
    if (/^#{1,6}\s/.test(block) || block.startsWith('```') || block.startsWith('|')) {
      kept.push(block);
      continue;
    }
    const linkText = [...block.matchAll(/\[([^\]]*)\]\([^)]*\)/g)]
      .map((match) => match[1] ?? '')
      .join(' ');
    const plain = block
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[*_`>#-]/g, '')
      .trim();
    if (plain.length === 0) continue;
    if (linkText.length > 0 && linkText.length / Math.max(1, plain.length) > 0.6) continue;
    if (plain.length < 80 && BOILERPLATE_LINE.test(plain)) continue;
    if (plain.length < 25 && !/[.!?:]$/.test(plain) && !block.startsWith('-')) continue;
    kept.push(block);
  }
  // Drop headings left with nothing under them before the next heading
  // of the same or higher level, except a final heading with content
  // already kept after it.
  const pruned: string[] = [];
  for (let i = 0; i < kept.length; i++) {
    const block = kept[i] as string;
    const heading = /^(#{1,6})\s/.exec(block);
    if (heading) {
      const level = (heading[1] as string).length;
      let hasContent = false;
      for (let j = i + 1; j < kept.length; j++) {
        const later = /^(#{1,6})\s/.exec(kept[j] as string);
        if (!later) { hasContent = true; break; }
        if ((later[1] as string).length <= level) break;
      }
      if (!hasContent) continue;
    }
    pruned.push(block);
  }
  return pruned.join('\n\n').trim();
}

interface Section {
  headingPath: string[];
  text: string;
}

function splitSections(markdown: string): Section[] {
  const sections: Section[] = [];
  const path: string[] = [];
  let current: string[] = [];
  const flush = () => {
    const text = current.join('\n').trim();
    if (text !== '') sections.push({ headingPath: [...path], text });
    current = [];
  };
  for (const line of markdown.split('\n')) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const level = (heading[1] as string).length;
      path.length = level - 1;
      path[level - 1] = (heading[2] as string).replace(/\s+\[\d+\]$/, '').trim();
    }
    current.push(line);
  }
  flush();
  return sections;
}

// Splits one long text at paragraph, then sentence, then word
// boundaries so no chunk passes the character cap, carrying the tail
// of each chunk into the next as overlap when asked.
function splitLong(text: string, maxChars: number, overlapChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf('\n\n', maxChars);
    if (cut < maxChars * 0.4) cut = rest.lastIndexOf('. ', maxChars);
    if (cut < maxChars * 0.4) cut = rest.lastIndexOf(' ', maxChars);
    if (cut <= 0) cut = maxChars;
    const piece = rest.slice(0, cut).trim();
    pieces.push(piece);
    const overlap =
      overlapChars > 0 ? piece.slice(-overlapChars).replace(/^\S*\s/, '') : '';
    rest = (overlap ? `${overlap} ` : '') + rest.slice(cut).trim();
    // Overlap must never make the loop stand still on tiny caps.
    if (rest.length >= text.length && pieces.length > 1) break;
  }
  if (rest.trim() !== '') pieces.push(rest.trim());
  return pieces;
}

export function chunkMarkdown(markdown: string, chunking: Chunking): MarkdownChunk[] {
  const maxChars = chunking.maxChars ?? (chunking.maxTokens ? chunking.maxTokens * 4 : 4000);
  const overlapChars = Math.min(
    chunking.overlapChars ?? (chunking.overlapTokens ? chunking.overlapTokens * 4 : 0),
    Math.floor(maxChars / 2),
  );
  const strategy = chunking.strategy ?? 'heading';
  const raw: Section[] = [];
  if (strategy === 'fixed') {
    for (const piece of splitLong(markdown.trim(), maxChars, overlapChars)) {
      raw.push({ headingPath: [], text: piece });
    }
  } else {
    // heading: one chunk per section, split when oversized.
    // structured: small neighbouring sections merge up to the cap,
    // which suits retrieval over pages with many short headings.
    let pending: Section | null = null;
    const pushSection = (section: Section) => {
      for (const piece of splitLong(section.text, maxChars, overlapChars)) {
        raw.push({ headingPath: section.headingPath, text: piece });
      }
    };
    for (const section of splitSections(markdown)) {
      if (strategy === 'structured' && section.text.length < maxChars) {
        if (pending && pending.text.length + section.text.length + 2 <= maxChars) {
          pending = {
            headingPath: pending.headingPath,
            text: `${pending.text}\n\n${section.text}`,
          };
          continue;
        }
        if (pending) pushSection(pending);
        pending = section;
      } else {
        if (pending) {
          pushSection(pending);
          pending = null;
        }
        pushSection(section);
      }
    }
    if (pending) pushSection(pending);
  }
  return raw
    .filter((section) => section.text.trim() !== '')
    .map((section, index) => ({
      index,
      text: section.text,
      headingPath: section.headingPath.filter(Boolean),
      charCount: section.text.length,
      tokenEstimate: estimateTokens(section.text),
    }));
}

// Cuts markdown to a token budget at a block boundary where one is
// near, else a word boundary, and says whether anything was cut. The
// estimate is the same four-characters-a-token rule the receipt uses,
// so the budget and the receipt agree.
export function truncateToTokenBudget(
  markdown: string,
  maxTokens: number,
): { markdown: string; truncated: boolean } {
  const maxChars = maxTokens * 4;
  if (markdown.length <= maxChars) return { markdown, truncated: false };
  let cut = markdown.lastIndexOf('\n\n', maxChars);
  if (cut < maxChars * 0.5) cut = markdown.lastIndexOf(' ', maxChars);
  if (cut <= 0) cut = maxChars;
  return { markdown: markdown.slice(0, cut).trim(), truncated: true };
}

export function markdownToPlain(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\|?[\s:|-]+\|?$/gm, '')
    .replace(/\|/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function yamlValue(value: string | null): string {
  if (value === null) return 'null';
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ')}"`;
}

export interface OutputContext {
  url: string;
  finalUrl: string;
  status: number;
  title: string | null;
  description: string | null;
  markdown: string;
  links: string[];
  fetchedAt: string;
  rawHtml: string;
  contentType?: string;
}

function frontmatterBody(context: OutputContext): string {
  const lines = [
    '---',
    `title: ${yamlValue(context.title)}`,
    `description: ${yamlValue(context.description)}`,
    `url: ${yamlValue(context.finalUrl)}`,
    `source_url: ${yamlValue(context.url)}`,
    `status: ${context.status}`,
    `fetched_at: ${yamlValue(context.fetchedAt)}`,
    '---',
    '',
    context.markdown,
  ];
  return lines.join('\n');
}

function csvCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function csvBody(context: OutputContext): string {
  const header = ['url', 'final_url', 'status', 'title', 'description', 'fetched_at', 'markdown'];
  const row = [
    context.url,
    context.finalUrl,
    String(context.status),
    context.title ?? '',
    context.description ?? '',
    context.fetchedAt,
    context.markdown,
  ];
  return `${header.join(',')}\n${row.map(csvCell).join(',')}\n`;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function xmlBody(context: OutputContext): string {
  const links = context.links
    .map((link) => `    <link>${xmlEscape(link)}</link>`)
    .join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<page>',
    `  <url>${xmlEscape(context.url)}</url>`,
    `  <finalUrl>${xmlEscape(context.finalUrl)}</finalUrl>`,
    `  <status>${context.status}</status>`,
    `  <title>${xmlEscape(context.title ?? '')}</title>`,
    `  <description>${xmlEscape(context.description ?? '')}</description>`,
    `  <fetchedAt>${xmlEscape(context.fetchedAt)}</fetchedAt>`,
    `  <markdown>${xmlEscape(context.markdown)}</markdown>`,
    '  <links>',
    links,
    '  </links>',
    '</page>',
    '',
  ].join('\n');
}

// A WARC 1.1 response record carrying the raw HTML as fetched, for
// archive tooling that reads WARC. The HTTP response block inside is
// reconstructed from what the scrape knows (status and content type);
// headers the fetcher did not keep are not invented.
function warcBody(context: OutputContext): string {
  const payload =
    `HTTP/1.1 ${context.status}\r\n` +
    `Content-Type: ${context.contentType || 'text/html; charset=utf-8'}\r\n` +
    `Content-Length: ${Buffer.byteLength(context.rawHtml, 'utf8')}\r\n` +
    '\r\n' +
    context.rawHtml;
  const lines = [
    'WARC/1.1',
    'WARC-Type: response',
    `WARC-Target-URI: ${context.finalUrl}`,
    `WARC-Date: ${context.fetchedAt}`,
    `WARC-Record-ID: <urn:uuid:${randomUUID()}>`,
    'Content-Type: application/http; msgtype=response',
    `Content-Length: ${Buffer.byteLength(payload, 'utf8')}`,
    '',
    payload,
    '',
    '',
  ];
  return lines.join('\r\n');
}

export function shapeOutput(format: OutputFormat, context: OutputContext): ShapedOutput {
  switch (format) {
    case 'frontmatter':
      return { format, contentType: 'text/markdown; charset=utf-8', body: frontmatterBody(context) };
    case 'plain':
      return { format, contentType: 'text/plain; charset=utf-8', body: markdownToPlain(context.markdown) };
    case 'csv':
      return { format, contentType: 'text/csv; charset=utf-8', body: csvBody(context) };
    case 'xml':
      return { format, contentType: 'application/xml; charset=utf-8', body: xmlBody(context) };
    case 'warc':
      return { format, contentType: 'application/warc', body: warcBody(context) };
    default:
      return { format, contentType: 'text/markdown; charset=utf-8', body: context.markdown };
  }
}
