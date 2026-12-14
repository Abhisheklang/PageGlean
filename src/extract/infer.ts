import * as cheerio from 'cheerio';
import { collectJsonLd, collectMicrodata, normKey } from './extract.js';
import type { ExtractionSchema, FieldSpec, ScalarType } from './schema.js';

// Schema inference: propose an extraction schema from what a page
// already declares about itself. The deterministic route reads, in
// order, the page's JSON-LD documents, its microdata items, and its
// labelled fields (definition lists and two-column table rows), and
// turns each property it finds into a field whose type is read from
// the value the page carries: a number for a numeric value, a boolean
// for a true or false value, a list for a list, a nested object for a
// nested object, and a string for everything else. Nothing is
// guessed: a page with none of those sources yields no schema, and
// the endpoint says so.
//
// The schema this produces is a starting point the caller edits. It
// is deliberately the same subset the extractor accepts, so an
// inferred schema can be sent straight back to /api/extract.

const MAX_INFERRED_FIELDS = 50;

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

// Turns a property name or a label into a field name the schema
// accepts: words joined in camelCase, punctuation dropped. Returns
// null when nothing usable remains.
export function fieldNameFrom(raw: string): string | null {
  const trimmed = raw.trim().replace(/['’]s\b/g, '');
  if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(trimmed) && trimmed.length <= 64) {
    // A name that is already valid keeps its shape, with the first
    // letter lowered unless the name is an acronym (SKU stays SKU,
    // Weight becomes weight).
    const first = trimmed.charAt(0);
    const second = trimmed.charAt(1);
    if (first >= 'A' && first <= 'Z' && !(second >= 'A' && second <= 'Z')) {
      return first.toLowerCase() + trimmed.slice(1);
    }
    return trimmed;
  }
  const words = trimmed
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0)
    .slice(0, 5);
  if (words.length === 0) return null;
  const name = words
    .map((word, index) => {
      const lower = word.toLowerCase();
      return index === 0 ? lower : lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join('');
  if (!name) return null;
  const prefixed = /^[A-Za-z_]/.test(name) ? name : `field${name}`;
  return prefixed.slice(0, 64);
}

function scalarFromValue(value: unknown): ScalarType | null {
  if (typeof value === 'number') return Number.isFinite(value) ? 'number' : null;
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '') return null;
    if (/^-?\d+(\.\d+)?$/.test(text.replace(/,/g, ''))) return 'number';
    if (/^(true|false)$/i.test(text)) return 'boolean';
    return 'string';
  }
  return null;
}

// The field spec for one value. depth counts field levels from the
// top of the schema; nested objects stop at the schema's own depth
// limit, and a value that cannot be represented (an empty list, a
// null, an object with no usable properties) yields null.
function specFromValue(value: unknown, depth: number): FieldSpec | null {
  const scalar = scalarFromValue(value);
  if (scalar) return { type: scalar };
  if (Array.isArray(value)) {
    const objects = value.filter(
      (item): item is Record<string, unknown> =>
        item !== null && typeof item === 'object' && !Array.isArray(item),
    );
    if (objects.length > 0 && objects.length === value.length && depth < 4) {
      // A list of records: the object fields are the union of the
      // records' keys, each typed from the first record carrying it.
      const fields: Record<string, FieldSpec> = {};
      const seen = new Set<string>();
      for (const object of objects) {
        for (const [key, inner] of Object.entries(object)) {
          if (key.startsWith('@')) continue;
          const name = fieldNameFrom(key);
          if (!name || seen.has(normKey(name))) continue;
          const spec = specFromValue(inner, depth + 1);
          if (!spec) continue;
          seen.add(normKey(name));
          fields[name] = spec;
        }
      }
      if (Object.keys(fields).length > 0) {
        return { type: 'array', items: { type: 'object', fields } };
      }
    }
    for (const item of value) {
      const itemScalar = scalarFromValue(item);
      if (itemScalar) return { type: 'array', items: { type: itemScalar } };
    }
    return value.length > 0 ? { type: 'array', items: { type: 'string' } } : null;
  }
  if (value && typeof value === 'object') {
    if (depth >= 4) return null;
    const fields: Record<string, FieldSpec> = {};
    const seen = new Set<string>();
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (key.startsWith('@')) continue;
      const name = fieldNameFrom(key);
      if (!name || seen.has(normKey(name))) continue;
      const spec = specFromValue(inner, depth + 1);
      if (!spec) continue;
      seen.add(normKey(name));
      fields[name] = spec;
    }
    return Object.keys(fields).length > 0 ? { type: 'object', fields } : null;
  }
  return null;
}

interface FieldSink {
  fields: Record<string, FieldSpec>;
  seen: Set<string>;
  add: (rawName: string, spec: FieldSpec | null) => void;
}

function makeSink(): FieldSink {
  const sink: FieldSink = {
    fields: {},
    seen: new Set<string>(),
    add: (rawName, spec) => {
      if (!spec) return;
      if (Object.keys(sink.fields).length >= MAX_INFERRED_FIELDS) return;
      const name = fieldNameFrom(rawName);
      if (!name || sink.seen.has(normKey(name))) return;
      sink.seen.add(normKey(name));
      sink.fields[name] = spec;
    },
  };
  return sink;
}

// Label to value pairs from definition lists and two-column tables,
// the page's own labelled fields. A label longer than 80 characters
// is prose, not a label, and is skipped.
function labelledValues($: cheerio.CheerioAPI): Array<{ label: string; value: string }> {
  const pairs: Array<{ label: string; value: string }> = [];
  $('dl').each((_, list) => {
    const $list = $(list);
    $list.children('dt').each((_, term) => {
      const $term = $(term);
      const $value = $term.next('dd');
      if ($value.length === 0) return;
      const label = collapse($term.text());
      const value = collapse($value.text());
      if (label && label.length <= 80 && value) pairs.push({ label, value });
    });
  });
  $('table').each((_, table) => {
    $(table)
      .find('tr')
      .each((_, row) => {
        const cells = $(row).children('th, td');
        if (cells.length !== 2) return;
        const label = collapse(cells.eq(0).text());
        const value = collapse(cells.eq(1).text());
        if (label && label.length <= 80 && value) pairs.push({ label, value });
      });
  });
  return pairs;
}

// Infers a schema from one page of HTML, or returns null when the
// page declares nothing the inference can read.
export function inferSchemaFromHtml(html: string): ExtractionSchema | null {
  const $ = cheerio.load(html);
  const sink = makeSink();

  for (const doc of collectJsonLd($)) {
    for (const [key, value] of Object.entries(doc)) {
      if (key.startsWith('@')) continue;
      sink.add(key, specFromValue(value, 1));
    }
  }
  for (const item of collectMicrodata($)) {
    for (const [key, value] of Object.entries(item)) {
      if (key.startsWith('@')) continue;
      sink.add(key, specFromValue(value, 1));
    }
  }
  // Scripts and styles are not labels; remove them before reading
  // labelled text, as the extractor does.
  $('script, style, noscript').remove();
  for (const { label, value } of labelledValues($)) {
    sink.add(label, specFromValue(value, 1));
  }

  if (Object.keys(sink.fields).length === 0) return null;
  return { type: 'object', fields: sink.fields };
}
