// The prefix reading route: GET /read/<address> answers with the
// page as markdown, for tools that can only fetch a URL. The target
// address rides in the path itself, either written out
// (/read/https://example.com/article) or percent-encoded as one
// segment. A query string on the prefix address belongs to the
// target page, because that is where a reader pasting an address
// after /read/ expects it to land; the one exception is a fully
// encoded target, whose own query is already inside the encoding.
//
// This module only reads the target out of the request. The scrape
// itself runs through the same service, guard, robots handling and
// rate limits as POST /api/scrape, wired in app.ts.

export function targetFromPrefixPath(rawPath: string, rawQuery: string): string | null {
  const prefix = '/read/';
  if (!rawPath.startsWith(prefix)) return null;
  let rest = rawPath.slice(prefix.length);
  if (rest === '') return null;
  // A fully encoded target arrives as one segment with no literal
  // scheme separator. Decode it once; a written-out target keeps its
  // own percent escapes for the scrape service to handle.
  if (!/^https?:\/\//i.test(rest)) {
    try {
      rest = decodeURIComponent(rest);
    } catch {
      return null;
    }
  }
  if (!/^https?:\/\//i.test(rest)) return null;
  if (rawQuery) {
    rest += (rest.includes('?') ? '&' : '?') + rawQuery;
  }
  try {
    const parsed = new URL(rest);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

// The markdown answer: a short front matter block naming the source,
// then the cleaned markdown exactly as a scrape returns it.
export function prefixMarkdown(result: {
  title: string | null;
  finalUrl: string;
  markdown: string;
  tokens: { markdown: number };
}): string {
  const title = (result.title ?? 'Untitled page').replace(/"/g, "'");
  const head = [
    '---',
    `title: "${title}"`,
    `source: ${result.finalUrl}`,
    `markdown_tokens_estimate: ${result.tokens.markdown}`,
    '---',
    '',
  ].join('\n');
  return head + (result.markdown.endsWith('\n') ? result.markdown : `${result.markdown}\n`);
}
