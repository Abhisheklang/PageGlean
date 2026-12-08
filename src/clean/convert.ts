import * as cheerio from 'cheerio';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';

export interface ExtractedContent {
  title: string | null;
  description: string | null;
  markdown: string;
  links: string[];
  textLength: number;
  linkDensity: number;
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

function collectLinks($: cheerio.CheerioAPI, baseUrl: string): string[] {
  const seen = new Set<string>();
  $('a[href]').each((_, element) => {
    const href = $(element).attr('href');
    if (!href) return;
    try {
      const resolved = new URL(href, baseUrl);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
      resolved.hash = '';
      seen.add(resolved.toString());
    } catch {
      // A malformed href is the page's problem, not the scrape's. Skip it.
    }
  });
  return [...seen].slice(0, 500);
}

// The anchor text of each link on the page, keyed by absolute URL,
// first occurrence winning. The crawler uses these to judge how
// relevant a discovered link looks for a caller's goal before the
// linked page itself is fetched.
export function collectLinkAnchors(html: string, baseUrl: string): Map<string, string> {
  const $ = cheerio.load(html);
  const anchors = new Map<string, string>();
  $('a[href]').each((_, element) => {
    const href = $(element).attr('href');
    if (!href) return;
    try {
      const resolved = new URL(href, baseUrl);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
      resolved.hash = '';
      const key = resolved.toString();
      if (!anchors.has(key)) {
        anchors.set(key, collapseWhitespace($(element).text()));
      }
    } catch {
      // A malformed href is skipped, as in collectLinks.
    }
  });
  return anchors;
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

// Turns one page of HTML into cleaned markdown plus the measurements the
// receipt reports. Heuristics are deliberately plain: drop known junk
// elements and named boilerplate blocks, prefer the main or article
// element, then convert what is left.
export function extractContent(html: string, baseUrl: string): ExtractedContent {
  const $ = cheerio.load(html);

  const title =
    $('meta[property="og:title"]').attr('content')?.trim() ||
    $('title').first().text().trim() ||
    null;
  const description =
    $('meta[name="description"]').attr('content')?.trim() ||
    $('meta[property="og:description"]').attr('content')?.trim() ||
    null;

  const links = collectLinks($, baseUrl);

  $(JUNK_ELEMENTS).remove();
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
  const text = collapseWhitespace(root.text());

  let linkTextLength = 0;
  root.find('a').each((_, element) => {
    linkTextLength += collapseWhitespace($(element).text()).length;
  });
  const linkDensity = text.length > 0 ? Math.min(1, linkTextLength / text.length) : 0;

  const turndown = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
  });
  turndown.use(gfm);

  const markdown = turndown
    .turndown(root.html() ?? '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    title,
    description,
    markdown,
    links,
    textLength: text.length,
    linkDensity: Math.round(linkDensity * 1000) / 1000,
  };
}
