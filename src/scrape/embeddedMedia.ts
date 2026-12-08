import * as cheerio from 'cheerio';

// Finds the media a page embeds: every audio and video element, with
// the address it would play from. A browser plays the element's own
// src, or the first source child it can use, so that is what is
// collected here: one address per element, resolved against the
// page's final address, duplicates removed. The addresses are not
// fetched by this module; the scrape service fetches them through the
// same guarded fetch as any page, under the same robots rules.

export interface EmbeddedMedia {
  kind: 'audio' | 'video';
  url: string;
}

export function collectEmbeddedMedia(html: string, baseUrl: string): EmbeddedMedia[] {
  if (!html) return [];
  const $ = cheerio.load(html);
  const found: EmbeddedMedia[] = [];
  const seen = new Set<string>();
  $('audio, video').each((_, element) => {
    const kind = element.tagName === 'audio' ? 'audio' : 'video';
    let candidate = $(element).attr('src') ?? '';
    if (!candidate) {
      $(element)
        .find('source')
        .each((_, source) => {
          if (!candidate) candidate = $(source).attr('src') ?? '';
        });
    }
    if (!candidate) return;
    let absolute: string;
    try {
      absolute = new URL(candidate, baseUrl).toString();
    } catch {
      return;
    }
    if (seen.has(absolute)) return;
    seen.add(absolute);
    found.push({ kind, url: absolute });
  });
  return found;
}
