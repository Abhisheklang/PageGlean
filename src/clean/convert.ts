import * as cheerio from 'cheerio';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import type { MarkdownStyle, Retention } from '../scrape/options.js';

export interface ExtractedContent {
  title: string | null;
  description: string | null;
  markdown: string;
  links: string[];
  // The anchor text of each link, keyed by absolute URL, first
  // occurrence winning. Collected in the same pass as links, from
  // the one parse of the page; the crawler uses these to judge how
  // relevant a discovered link looks for a caller's goal before the
  // linked page itself is fetched.
  linkAnchors: Map<string, string>;
  textLength: number;
  linkDensity: number;
  // Notes about caller controls that could not be applied as asked:
  // a selector that matched nothing, an iframe with no inline
  // document to read. Empty on an ordinary extraction.
  warnings: string[];
}

export interface ExtractOptions {
  targetSelectors?: string[];
  removeSelectors?: string[];
  excludedTags?: string[];
  retention?: Retention;
  markdownStyle?: MarkdownStyle;
  includeIframes?: boolean;
  includeShadowDom?: boolean;
}

// Elements that never carry the main content of a page.
const JUNK_ELEMENTS = [
  'script',
  'style',
  'noscript',
  'iframe',
  'form',
  'button',
  'input',
  'select',
  'textarea',
  'nav',
  'header',
  'footer',
  'aside',
  'svg',
  'canvas',
  'video',
  'audio',
  'map',
  'object',
  'embed',
].join(', ');

// Class and id words that mark boilerplate blocks: cookie and consent
// banners, popups, subscription prompts, sidebars, share rows and page
// furniture. Matched as whole words split on dashes, underscores and
// spaces, so a class like "article" or "content" is never caught by them.
// Words like "header", "footer" and "menu" are not in this list even
// though they often name page furniture: they also name real content (an
// article's headline block, a restaurant's menu), and the header, footer
// and nav elements themselves are already removed by element name above.
const JUNK_WORDS = new Set([
  'cookie',
  'cookies',
  'consent',
  'gdpr',
  'ccpa',
  'popup',
  'modal',
  'newsletter',
  'subscribe',
  'subscription',
  'sidebar',
  'nav',
  'navigation',
  'banner',
  'promo',
  'promotional',
  'advert',
  'adverts',
  'advertisement',
  'share',
  'sharing',
  'breadcrumb',
  'breadcrumbs',
  'pagination',
  'toolbar',
  'masthead',
  'colophon',
  'paywall',
]);

const ROLE_JUNK = new Set([
  'navigation',
  'banner',
  'contentinfo',
  'complementary',
  'search',
  'menubar',
  'menu',
]);

function hasJunkName(value: string | undefined): boolean {
  if (!value) return false;
  return value
    .toLowerCase()
    .split(/[-_\s]+/)
    .some((word) => JUNK_WORDS.has(word));
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

// One pass over the page's links collects both the link list (the
// first 500 distinct addresses, as the result reports them) and the
// anchor text for those addresses. This used to be two
// passes over two parses of the same HTML; on a large page the
// second parse was a quarter of the scrape time.
function collectLinks(
  $: cheerio.CheerioAPI,
  baseUrl: string,
): { links: string[]; linkAnchors: Map<string, string> } {
  const seen = new Set<string>();
  const linkAnchors = new Map<string, string>();
  $('a[href]').each((_, element) => {
    const href = $(element).attr('href');
    if (!href) return;
    try {
      const resolved = new URL(href, baseUrl);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
      resolved.hash = '';
      const key = resolved.toString();
      // Both collections stop at the 500 links the result reports:
      // the crawler only ever looks up anchors for those links, and
      // a page with a hundred thousand links should not leave a
      // hundred thousand entries in memory and the scrape cache.
      if (seen.size < 500) seen.add(key);
      if (!linkAnchors.has(key) && linkAnchors.size < 500) {
        linkAnchors.set(key, collapseWhitespace($(element).text()));
      }
    } catch {
      // A malformed href is the page's problem, not the scrape's. Skip it.
    }
  });
  return { links: [...seen], linkAnchors };
}

function pickContentRoot($: cheerio.CheerioAPI): cheerio.Cheerio<any> {
  const main = $('main').first();
  if (main.length > 0 && collapseWhitespace(main.text()).length >= 200) return main;

  let best: cheerio.Cheerio<any> | null = null;
  let bestLength = 0;
  $('article').each((_, element) => {
    const length = collapseWhitespace($(element).text()).length;
    if (length > bestLength) {
      bestLength = length;
      best = $(element);
    }
  });
  if (best !== null && bestLength >= 200) return best;

  const body = $('body');
  return body.length > 0 ? body : $.root();
}

// Applies the removal and retention controls inside one content
// root and converts what is left. Shared by the ordinary path (root
// picked by heuristic) and the target-selector path (root built from
// exactly what the caller named).
function convertRoot(
  $: cheerio.CheerioAPI,
  root: cheerio.Cheerio<any>,
  options: ExtractOptions,
  warnings: string[],
): { markdown: string; textLength: number; linkDensity: number } {
  root.find(JUNK_ELEMENTS).remove();
  for (const tag of options.excludedTags ?? []) root.find(tag).remove();
  for (const selector of options.removeSelectors ?? []) {
    try {
      root.find(selector).remove();
      if (root.is(selector)) root.empty();
    } catch {
      warnings.push(`The remove selector "${selector}" is not a selector this parser accepts, so nothing was removed for it.`);
    }
  }
  const retention = options.retention ?? {};
  if (retention.links === 'text' || retention.links === 'remove') {
    root.find('a').each((_, element) => {
      const $element = $(element);
      if (retention.links === 'remove') $element.remove();
      else $element.replaceWith($element.text());
    });
  }
  if (retention.images === 'alt' || retention.images === 'remove') {
    root.find('img').each((_, element) => {
      const $element = $(element);
      if (retention.images === 'remove') $element.remove();
      else $element.replaceWith($element.attr('alt') ?? '');
    });
  }
  const text = collapseWhitespace(root.text());
  let linkTextLength = 0;
  root.find('a').each((_, element) => {
    linkTextLength += collapseWhitespace($(element).text()).length;
  });
  const linkDensity = text.length > 0 ? Math.min(1, linkTextLength / text.length) : 0;
  const style = options.markdownStyle ?? {};
  const turndown = new TurndownService({
    headingStyle: style.headingStyle ?? 'atx',
    codeBlockStyle: style.codeBlockStyle ?? 'fenced',
    bulletListMarker: style.bulletListMarker ?? '-',
    emDelimiter: style.emDelimiter ?? '*',
    strongDelimiter: style.strongDelimiter ?? '**',
    linkStyle: style.linkStyle ?? 'inlined',
  });
  turndown.use(gfm);
  const markdown = turndown
    .turndown(root.html() ?? '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { markdown, textLength: text.length, linkDensity: Math.round(linkDensity * 1000) / 1000 };
}

// Turns one page of HTML into cleaned markdown plus the measurements the
// receipt reports. Heuristics are deliberately plain: drop known junk
// elements and named boilerplate blocks, prefer the main or article
// element, then convert what is left. Caller controls narrow that:
// target selectors replace the heuristic root with exactly the named
// elements, remove selectors and excluded tags take elements out, and
// retention decides whether links and images survive into markdown.
export function extractContent(
  html: string,
  baseUrl: string,
  options: ExtractOptions = {},
): ExtractedContent {
  const $ = cheerio.load(html);
  const warnings: string[] = [];

  const title =
    $('meta[property="og:title"]').attr('content')?.trim() ||
    $('title').first().text().trim() ||
    null;
  const description =
    $('meta[name="description"]').attr('content')?.trim() ||
    $('meta[property="og:description"]').attr('content')?.trim() ||
    null;

  const { links, linkAnchors } = collectLinks($, baseUrl);

  // Static iframe and shadow content, when asked for: an iframe with
  // an inline srcdoc document and a declarative shadow template both
  // carry their content in the HTML itself, so they can be read
  // without a browser. An iframe pointing at another address cannot;
  // the rendered path reads those live, and here it is named in a
  // warning instead of silently dropped.
  if (options.includeShadowDom) {
    $('template[shadowrootmode], template[shadowroot]').each((_, element) => {
      const $element = $(element);
      $element.replaceWith(`<div data-pageglean-shadow="1">${$element.html() ?? ''}</div>`);
    });
  }
  if (options.includeIframes) {
    let external = 0;
    $('iframe').each((_, element) => {
      const $element = $(element);
      const srcdoc = $element.attr('srcdoc');
      if (srcdoc) {
        $element.replaceWith(`<div data-pageglean-iframe="1">${srcdoc}</div>`);
      } else if ($element.attr('src')) {
        external += 1;
      }
    });
    if (external > 0) {
      warnings.push(
        `${external} iframe${external === 1 ? '' : 's'} load${external === 1 ? 's' : ''} a separate address and could not be read from the fetched HTML. A browser-rendered scrape (actions, waitFor or script) reads iframe content live.`,
      );
    }
  }

  const targets = options.targetSelectors ?? [];
  if (targets.length > 0) {
    const matched: string[] = [];
    const seenElements = new Set<unknown>();
    for (const selector of targets) {
      let found: cheerio.Cheerio<any>;
      try {
        found = $(selector);
      } catch {
        warnings.push(`The target selector "${selector}" is not a selector this parser accepts, so it matched nothing.`);
        continue;
      }
      if (found.length === 0) {
        warnings.push(`The target selector "${selector}" matched nothing on this page.`);
      }
      found.each((_, element) => {
        if (seenElements.has(element)) return;
        // Skip an element already inside an earlier match.
        let ancestor: unknown = $(element).parent().get(0);
        let nested = false;
        while (ancestor) {
          if (seenElements.has(ancestor)) { nested = true; break; }
          ancestor = $(ancestor as never).parent().get(0);
        }
        if (nested) return;
        seenElements.add(element);
        matched.push($.html(element) ?? '');
      });
    }
    const fragment = cheerio.load(`<body><div id="pageglean-target">${matched.join('\n')}</div></body>`);
    const converted = convertRoot(fragment, fragment('#pageglean-target'), options, warnings);
    return { title, description, links, linkAnchors, warnings, ...converted };
  }

  $(JUNK_ELEMENTS).remove();
  for (const tag of options.excludedTags ?? []) $(tag).remove();
  for (const selector of options.removeSelectors ?? []) {
    try {
      $(selector).remove();
    } catch {
      warnings.push(`The remove selector "${selector}" is not a selector this parser accepts, so nothing was removed for it.`);
    }
  }
  $('[class], [id]').each((_, element) => {
    const $element = $(element);
    if (hasJunkName($element.attr('class')) || hasJunkName($element.attr('id'))) {
      $element.remove();
    }
  });
  $('[role]').each((_, element) => {
    const role = ($(element).attr('role') ?? '').toLowerCase();
    if (ROLE_JUNK.has(role)) $(element).remove();
  });
  $('[aria-hidden="true"]').remove();

  const root = pickContentRoot($);
  // Removals already ran on the whole document; convertRoot repeats
  // them harmlessly inside the root and applies retention and style.
  const converted = convertRoot($, root, { ...options, removeSelectors: [] }, warnings);
  return { title, description, links, linkAnchors, warnings, ...converted };
}
