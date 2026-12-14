import * as cheerio from 'cheerio';
import { collectJsonLd } from './extract.js';

// Contact and social extraction: the addresses a page itself
// publishes. Emails come from mailto links, structured data and
// plain text (including the common "name [at] example.com" spelling,
// which is a publishing choice, not a puzzle to defeat: the address
// is written on the page either way). Phones come from tel links and
// structured data first, then from text that is plainly a phone
// number. Social links are anchors to known profile hosts. Nothing
// is inferred about a person; these are strings the page carries.

export interface SocialLink {
  platform: string;
  url: string;
}

export interface Contacts {
  emails: string[];
  phones: string[];
  socialLinks: SocialLink[];
  addresses: string[];
}

const SOCIAL_HOSTS: Array<{ platform: string; hosts: string[] }> = [
  { platform: 'x', hosts: ['twitter.com', 'x.com'] },
  { platform: 'linkedin', hosts: ['linkedin.com'] },
  { platform: 'github', hosts: ['github.com'] },
  { platform: 'instagram', hosts: ['instagram.com'] },
  { platform: 'facebook', hosts: ['facebook.com', 'fb.com'] },
  { platform: 'youtube', hosts: ['youtube.com', 'youtu.be'] },
  { platform: 'tiktok', hosts: ['tiktok.com'] },
  { platform: 'mastodon', hosts: ['mastodon.social', 'mastodon.online', 'fosstodon.org'] },
  { platform: 'bluesky', hosts: ['bsky.app'] },
  { platform: 'threads', hosts: ['threads.net'] },
  { platform: 'pinterest', hosts: ['pinterest.com'] },
  { platform: 'twitch', hosts: ['twitch.tv'] },
  { platform: 'discord', hosts: ['discord.gg', 'discord.com'] },
  { platform: 'telegram', hosts: ['t.me', 'telegram.me'] },
  { platform: 'whatsapp', hosts: ['wa.me', 'api.whatsapp.com'] },
];

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const OBFUSCATED_EMAIL =
  /([A-Za-z0-9._%+-]+)\s*(?:\[at\]|\(at\)|\bat\b)\s*([A-Za-z0-9-]+(?:\s*(?:\[dot\]|\(dot\)|\bdot\b|\.)\s*[A-Za-z0-9-]+)+)/gi;
// A phone-shaped run: an optional country code, then digit groups
// separated by spaces, dashes, dots or parentheses. Plain long digit
// runs (order numbers, timestamps) do not match without a separator
// or a leading plus.
const PHONE_PATTERN =
  /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,5}\)[\s.-]?)?\d{3,5}(?:[\s.-]\d{3,5}){1,3}/g;

function cleanEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase().replace(/[.,;:]+$/, '');
  if (!/^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email)) return null;
  // Image and asset filenames read as addresses to a regex
  // (logo@2x.png); they are not mailboxes.
  if (/\.(png|jpe?g|gif|webp|svg|css|js|ico)$/.test(email)) return null;
  return email;
}

function cleanPhone(raw: string): string | null {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  // A date or a price range can be phone-shaped; a leading plus or a
  // parenthesis is the clearest signal, otherwise require at least
  // ten digits, the length of most national numbers with an area
  // code.
  if (!trimmed.startsWith('+') && !trimmed.includes('(') && digits.length < 10) return null;
  return trimmed.replace(/\s+/g, ' ');
}

export function socialPlatformOf(rawUrl: string): string | null {
  let host: string;
  try {
    host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
  for (const entry of SOCIAL_HOSTS) {
    if (entry.hosts.some((known) => host === known || host.endsWith(`.${known}`))) {
      return entry.platform;
    }
  }
  return null;
}

export function extractContacts(html: string, baseUrl = ''): Contacts {
  const $ = cheerio.load(html);
  const emails: string[] = [];
  const phones: string[] = [];
  const socialLinks: SocialLink[] = [];
  const addresses: string[] = [];
  const seenEmails = new Set<string>();
  const seenPhones = new Set<string>();
  const seenSocial = new Set<string>();

  const addEmail = (raw: string): void => {
    const email = cleanEmail(raw);
    if (email && !seenEmails.has(email)) {
      seenEmails.add(email);
      emails.push(email);
    }
  };
  const addPhone = (raw: string): void => {
    const phone = cleanPhone(raw);
    if (phone && !seenPhones.has(phone.replace(/\D/g, ''))) {
      seenPhones.add(phone.replace(/\D/g, ''));
      phones.push(phone);
    }
  };

  $('a[href]').each((_, element) => {
    const href = ($(element).attr('href') ?? '').trim();
    if (/^mailto:/i.test(href)) {
      addEmail(href.replace(/^mailto:/i, '').split('?')[0] ?? '');
      return;
    }
    if (/^tel:/i.test(href)) {
      addPhone(href.replace(/^tel:/i, ''));
      return;
    }
    let absolute = href;
    try {
      absolute = new URL(href, baseUrl || 'https://example.invalid/').toString();
    } catch {
      return;
    }
    const platform = socialPlatformOf(absolute);
    if (platform && !seenSocial.has(absolute)) {
      seenSocial.add(absolute);
      socialLinks.push({ platform, url: absolute });
    }
  });

  // Structured data carries the publisher's own contact fields.
  const walkStructured = (value: unknown, depth: number): void => {
    if (depth > 6 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) walkStructured(item, depth + 1);
      return;
    }
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      const name = key.toLowerCase();
      if (name === 'email' && typeof inner === 'string') addEmail(inner);
      else if ((name === 'telephone' || name === 'phone') && typeof inner === 'string') addPhone(inner);
      else if (name === 'sameas') {
        const urls = Array.isArray(inner) ? inner : [inner];
        for (const url of urls) {
          if (typeof url !== 'string') continue;
          const platform = socialPlatformOf(url);
          if (platform && !seenSocial.has(url)) {
            seenSocial.add(url);
            socialLinks.push({ platform, url });
          }
        }
      } else if (name === 'address' && inner && typeof inner === 'object') {
        const parts = ['streetAddress', 'addressLocality', 'addressRegion', 'postalCode', 'addressCountry']
          .map((part) => (inner as Record<string, unknown>)[part])
          .filter((part): part is string => typeof part === 'string' && part.trim() !== '');
        if (parts.length > 0) addresses.push(parts.join(', '));
      }
      walkStructured(inner, depth + 1);
    }
  };
  for (const doc of collectJsonLd($)) walkStructured(doc, 0);

  $('address').each((_, element) => {
    const text = $(element).text().replace(/\s+/g, ' ').trim();
    if (text && !addresses.includes(text)) addresses.push(text);
  });

  $('script, style, noscript').remove();
  const text = $('body').text().replace(/\s+/g, ' ');
  for (const match of text.matchAll(EMAIL_PATTERN)) addEmail(match[0]);
  for (const match of text.matchAll(OBFUSCATED_EMAIL)) {
    const domain = (match[2] as string).replace(/\s*(?:\[dot\]|\(dot\)|\bdot\b)\s*/gi, '.').replace(/\s+/g, '');
    addEmail(`${match[1]}@${domain}`);
  }
  for (const match of text.matchAll(PHONE_PATTERN)) addPhone(match[0]);

  return { emails, phones, socialLinks, addresses };
}
