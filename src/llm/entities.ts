// Entity clean-up: the same company, product or person scraped from
// many pages arrives spelled several ways ("North Peak Supply",
// "north peak supply.", "North Peak Supply Ltd"). This module groups
// those spellings into one entity per field, deterministically: a
// value is normalised by lowering the case, replacing punctuation
// with spaces, collapsing whitespace, and dropping the common
// company suffixes listed below while more than one word remains.
// Values that normalise to the same string are one entity; the
// canonical spelling is the variant seen most often, with ties
// broken by first sight. No model is involved and no two values are
// merged on a guess: "North Peak" and "North Peak Supply" normalise
// differently and stay apart.

import { ScrapeError } from '../guard/errors.js';

export interface EntityInput {
  url?: string;
  data: Record<string, unknown>;
}

export interface EntityVariant {
  value: string;
  count: number;
  urls: string[];
}

export interface EntityGroup {
  canonical: string;
  variants: EntityVariant[];
  count: number;
  urls: string[];
}

export interface EntitiesResult {
  fields: Record<string, EntityGroup[]>;
  sourcesUsed: number;
}

const COMPANY_SUFFIXES = new Set([
  'ltd', 'limited', 'inc', 'llc', 'llp', 'gmbh', 'corp', 'corporation',
  'co', 'company', 'pvt', 'private', 'plc', 'bv', 'nv', 'sa', 'ag',
  'pty', 'srl', 'kk', 'oy', 'ab', 'as', 'sro', 'sp zoo',
]);

export function normaliseEntityValue(value: string): string {
  const words = value
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 0);
  while (words.length > 1 && COMPANY_SUFFIXES.has(words[words.length - 1] as string)) {
    words.pop();
  }
  return words.join(' ');
}

interface GroupWork {
  variants: Map<string, { count: number; urls: string[]; firstSeen: number }>;
  count: number;
  urls: string[];
}

// Groups the text values of each field across the given extraction
// results. A field's array values contribute each of their text
// items. Numbers, booleans and nested objects are not entity names
// and are skipped.
export function groupEntities(inputs: EntityInput[]): EntitiesResult {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new ScrapeError(
      'INVALID_REQUEST',
      'The extractions argument must be a list of extraction results, each an object with a data map.',
    );
  }
  for (const [index, input] of inputs.entries()) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new ScrapeError(
        'INVALID_REQUEST',
        `extractions[${index}] must be an object with a data map, for example {"data": {"name": "North Peak"}}.`,
      );
    }
    if (input.data === null || typeof input.data !== 'object' || Array.isArray(input.data)) {
      throw new ScrapeError(
        'INVALID_REQUEST',
        `extractions[${index}].data must be an object map of field names to values, not ${Array.isArray(input.data) ? 'a list' : typeof input.data}.`,
      );
    }
    if (input.url !== undefined && typeof input.url !== 'string') {
      throw new ScrapeError('INVALID_REQUEST', `extractions[${index}].url must be a string.`);
    }
  }
  const byField = new Map<string, Map<string, GroupWork>>();
  let sequence = 0;

  const record = (field: string, rawValue: string, url: string | undefined): void => {
    const key = normaliseEntityValue(rawValue);
    if (!key) return;
    let fieldGroups = byField.get(field);
    if (!fieldGroups) {
      fieldGroups = new Map();
      byField.set(field, fieldGroups);
    }
    let group = fieldGroups.get(key);
    if (!group) {
      group = { variants: new Map(), count: 0, urls: [] };
      fieldGroups.set(key, group);
    }
    group.count += 1;
    if (url && !group.urls.includes(url)) group.urls.push(url);
    const shown = rawValue.replace(/\s+/g, ' ').trim();
    let variant = group.variants.get(shown);
    if (!variant) {
      variant = { count: 0, urls: [], firstSeen: sequence++ };
      group.variants.set(shown, variant);
    }
    variant.count += 1;
    if (url && !variant.urls.includes(url)) variant.urls.push(url);
  };

  for (const input of inputs) {
    for (const [field, value] of Object.entries(input.data)) {
      if (typeof value === 'string') {
        record(field, value, input.url);
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === 'string') record(field, item, input.url);
        }
      }
    }
  }

  const fields: Record<string, EntityGroup[]> = {};
  for (const [field, groups] of byField) {
    const list: EntityGroup[] = [];
    for (const group of groups.values()) {
      const variants = [...group.variants.entries()]
        .map(([value, work]) => ({ value, count: work.count, urls: work.urls, firstSeen: work.firstSeen }))
        .sort((a, b) => b.count - a.count || a.firstSeen - b.firstSeen);
      const canonical = variants[0];
      if (!canonical) continue;
      list.push({
        canonical: canonical.value,
        variants: variants.map(({ value, count, urls }) => ({ value, count, urls })),
        count: group.count,
        urls: group.urls,
      });
    }
    list.sort((a, b) => b.count - a.count || a.canonical.localeCompare(b.canonical));
    if (list.length > 0) fields[field] = list;
  }
  return { fields, sourcesUsed: inputs.length };
}
