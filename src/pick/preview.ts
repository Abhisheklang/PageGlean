import * as cheerio from 'cheerio';

// Builds the pickable view of a fetched page for the playground's
// page-pick mode. The page arrives here already fetched through the
// guarded pipeline; what this module produces is a rendering the
// operator's browser can display and click without the page being
// able to act:
//
// - Every script is removed, along with iframes, objects, embeds and
//   the other elements that run code or load a nested document.
// - Every event handler attribute (onclick and its kin) is removed,
//   and form actions are stripped, so nothing in the view submits
//   anywhere.
// - Subresources are not loaded at all: src, srcset, poster and form
//   action attributes are removed, so the browser fetches nothing
//   from the page's origin while the view is open. The original
//   address of each removed src is kept in a data attribute, where
//   the picker can show it but the browser will not follow it.
// - Style elements are removed and url() references are cut out of
//   inline styles, because a stylesheet can point the browser at
//   addresses the guard never saw. The view therefore shows the
//   page's structure and text without its downloaded styling.
// - Link addresses with script or data schemes are neutralised.
//
// What remains is the page's own markup and text, inert. The picker
// in the playground reads clicks on it from the parent document and
// turns them into CSS selectors; no code from the page ever runs.

const REMOVED_ELEMENTS = [
  'script',
  'noscript',
  'iframe',
  'object',
  'embed',
  'applet',
  'base',
  'link',
  'style',
  'frame',
  'frameset',
].join(', ');

// Attributes that make the browser fetch something. The value moves
// to a data attribute (display only) and the attribute itself goes.
const FETCH_ATTRIBUTES = ['src', 'poster', 'formaction', 'background', 'dynsrc', 'lowsrc'];

function isUnsafeScheme(value: string): boolean {
  const scheme = value.trim().toLowerCase();
  return (
    scheme.startsWith('javascript:') ||
    scheme.startsWith('vbscript:') ||
    scheme.startsWith('data:text/html')
  );
}

export function buildPickPreview(html: string, finalUrl: string): string {
  const $ = cheerio.load(html);
  $(REMOVED_ELEMENTS).remove();
  $('meta[http-equiv]').remove();

  $('*').each((_, element) => {
    const attribs = (element as { attribs?: Record<string, string> }).attribs ?? {};
    for (const name of Object.keys(attribs)) {
      const lower = name.toLowerCase();
      if (lower.startsWith('on')) {
        $(element).removeAttr(name);
        continue;
      }
      if (FETCH_ATTRIBUTES.includes(lower)) {
        const value = attribs[name] as string;
        if (value && lower === 'src') {
          try {
            $(element).attr('data-pg-src', new URL(value, finalUrl).toString());
          } catch {
            // An unresolvable address is dropped with the attribute.
          }
        }
        $(element).removeAttr(name);
        continue;
      }
      if (lower === 'srcset') {
        $(element).removeAttr(name);
        continue;
      }
      if (lower === 'href' || lower === 'xlink:href' || lower === 'action') {
        if (isUnsafeScheme(attribs[name] as string)) $(element).attr(name, '#');
        continue;
      }
      if (lower === 'style') {
        const cleaned = (attribs[name] as string).replace(/url\([^)]*\)/gi, 'none');
        if (cleaned !== attribs[name]) $(element).attr('style', cleaned);
      }
    }
  });

  // Forms keep their fields (they are part of the page's structure,
  // and picking a field inside one is legitimate) but lose anywhere
  // to send them.
  $('form').removeAttr('action').removeAttr('method');

  $('html').attr('data-pageglean-pick', '1');
  // Cheerio keeps the source document's doctype when it had one; the
  // view carries exactly one either way.
  const rendered = $.html().replace(/^\s*<!doctype[^>]*>/i, '');
  return `<!doctype html>\n${rendered}`;
}
