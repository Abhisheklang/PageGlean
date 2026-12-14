import * as cheerio from 'cheerio';
import { extractContacts } from './contacts.js';
import type { CollectKind, ExtractionSchema, FieldSpec } from './schema.js';
import { evaluateXPath } from './xpath.js';

// Deterministic structured extraction. No model is involved: a schema
// field is filled from the page's own structured data first (JSON-LD,
// then microdata, then meta tags), then from its tables, then from
// labelled text on the page. Every filled field records which of those
// sources produced it, and a field nothing matched is reported missing
// with a null value. Values are never guessed: a source only fills a
// field when its text converts cleanly to the field's declared type.

export type FieldSource =
  | 'json-ld'
  | 'microdata'
  | 'meta'
  | 'table'
  | 'text'
  | 'recipe'
  | 'selector'
  | 'xpath'
  | 'regex'
  | 'contact'
  // Only in the opt-in LLM-filled mode: the value came from the
  // configured language model, not from a page source the extractor
  // can point at. Deterministic extraction never produces it.
  | 'llm-filled';

export interface ExtractionOutcome {
  data: Record<string, unknown>;
  fieldSources: Record<string, FieldSource>;
  missing: string[];
  // A CSS selector that finds the element each value came from, for the
  // fields where the value came from one element. Callers can save
  // these as a recipe for the site.
  selectors: Record<string, string>;
}

type El = cheerio.Cheerio<any>;
type Api = cheerio.CheerioAPI;

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

// The comparison form of a name or label: lowercase, letters and digits
// only, so "og:title", "ogTitle" and "title" all reduce to comparable
// strings.
export function normKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function tokensOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

// --- Value conversion -------------------------------------------------

function coerceNumber(raw: string): number | null {
  const match = raw.replace(/,/g, '').match(/-?\d+(\.\d+)?/);
  if (!match) return null;
  const value = Number(match[0]);
  return Number.isFinite(value) ? value : null;
}

function coerceBoolean(raw: string): boolean | null {
  const key = normKey(raw);
  if (key.includes('outofstock') || key.includes('soldout')) return false;
  if (key.includes('instock')) return true;
  if (['true', 'yes', 'y', 'available', '1'].includes(key)) return true;
  if (['false', 'no', 'n', 'unavailable', '0'].includes(key)) return false;
  return null;
}

// Converts one raw value to the field's declared scalar or array type.
// Returns undefined when the value does not convert, which the caller
// reads as "this source does not fill the field" and moves on.
function coerce(raw: unknown, spec: FieldSpec): unknown {
  if (spec.type === 'string') {
    if (typeof raw === 'string') {
      const text = collapse(raw);
      return text.length > 0 ? text : undefined;
    }
    if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
    return undefined;
  }
  if (spec.type === 'number') {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
    if (typeof raw === 'string') {
      const value = coerceNumber(raw);
      return value === null ? undefined : value;
    }
    return undefined;
  }
  if (spec.type === 'boolean') {
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'string') {
      const value = coerceBoolean(raw);
      return value === null ? undefined : value;
    }
    return undefined;
  }
  if (spec.type === 'array' && spec.items && spec.items.type !== 'object') {
    const itemSpec: FieldSpec = { type: spec.items.type };
    const list = Array.isArray(raw) ? raw : [raw];
    const values: unknown[] = [];
    for (const item of list) {
      const value = coerce(item, itemSpec);
      if (value !== undefined) values.push(value);
    }
    return values.length > 0 ? values : undefined;
  }
  return undefined;
}

// Coerces one raw value (from structured data, or from the opt-in
// LLM-filled mode's answer) to a field's declared type. Undefined
// means the value does not fit the type and must not fill the field.
export function coerceValue(raw: unknown, spec: FieldSpec): unknown {
  return coerce(raw, spec);
}

// --- Structured data sources ------------------------------------------

function flattenDocs(parsed: unknown, out: unknown[]): void {
  if (Array.isArray(parsed)) {
    for (const item of parsed) flattenDocs(item, out);
    return;
  }
  if (parsed && typeof parsed === 'object') {
    out.push(parsed);
    const graph = (parsed as Record<string, unknown>)['@graph'];
    if (Array.isArray(graph)) {
      for (const item of graph) flattenDocs(item, out);
    }
  }
}

export function collectJsonLd($: Api): Record<string, unknown>[] {
  const docs: Record<string, unknown>[] = [];
  $('script[type="application/ld+json"]').each((_, element) => {
    const raw = $(element).text();
    if (!raw.trim()) return;
    try {
      const flat: unknown[] = [];
      flattenDocs(JSON.parse(raw), flat);
      for (const doc of flat) {
        if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
          docs.push(doc as Record<string, unknown>);
        }
      }
    } catch {
      // A page's broken JSON-LD is the page's problem. Other sources
      // still get their chance.
    }
  });
  return docs;
}

// An index from normalised property name to every value carried under
// that name anywhere in the given objects, in document order.
function buildKeyIndex(roots: Record<string, unknown>[]): Map<string, unknown[]> {
  const index = new Map<string, unknown[]>();
  const walk = (value: unknown, depth: number): void => {
    if (depth > 6 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      const name = normKey(key);
      const list = index.get(name) ?? [];
      list.push(inner);
      index.set(name, list);
      walk(inner, depth + 1);
    }
  };
  for (const root of roots) walk(root, 0);
  return index;
}

function microdataValue(element: El): unknown {
  const content = element.attr('content');
  if (content !== undefined) return content;
  const tag = (element.prop('tagName') as string | undefined)?.toLowerCase() ?? '';
  if (tag === 'meta') return element.attr('content') ?? '';
  if (tag === 'time') return element.attr('datetime') ?? collapse(element.text());
  if (tag === 'a' || tag === 'link') return element.attr('href') ?? collapse(element.text());
  if (tag === 'img') return element.attr('src') ?? '';
  if (tag === 'data') return element.attr('value') ?? collapse(element.text());
  return collapse(element.text());
}

export function collectMicrodata($: Api): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  $('[itemscope]').each((_, scopeElement) => {
    const item: Record<string, unknown> = {};
    const $scope = $(scopeElement);
    $scope.find('[itemprop]').each((_, propElement) => {
      const $prop = $(propElement);
      // A property belongs to its nearest enclosing item; properties of
      // a nested item belong to that item, not this one.
      const owner = $prop.closest('[itemscope]');
      if (owner.length > 0 && owner[0] !== scopeElement && !$prop.is('[itemscope]')) return;
      const name = $prop.attr('itemprop');
      if (!name) return;
      if ($prop.is('[itemscope]')) {
        // The nested item itself is the value; it is also collected as
        // its own item by the outer loop.
        return;
      }
      item[name] = microdataValue($prop);
    });
    const type = $scope.attr('itemtype');
    if (type) item['@type'] = type.split('/').pop() ?? type;
    items.push(item);
  });
  return items;
}

const META_ALIASES: Record<string, string[]> = {
  title: ['og:title', 'twitter:title'],
  description: ['description', 'og:description', 'twitter:description'],
  image: ['og:image', 'twitter:image', 'og:image:url'],
  price: ['product:price:amount', 'og:price:amount', 'price'],
  currency: ['product:price:currency', 'og:price:currency'],
};

function collectMeta($: Api): Map<string, string> {
  const meta = new Map<string, string>();
  $('meta').each((_, element) => {
    const key = $(element).attr('property') ?? $(element).attr('name');
    const content = $(element).attr('content');
    if (key && content && !meta.has(key)) meta.set(key, content);
  });
  const title = $('title').first().text().trim();
  if (title && !meta.has('title')) meta.set('title', title);
  return meta;
}

function fromMeta(meta: Map<string, string>, name: string, spec: FieldSpec): unknown {
  if (spec.type !== 'string' && spec.type !== 'number') return undefined;
  const wanted = normKey(name);
  const candidates: string[] = [];
  for (const alias of META_ALIASES[wanted] ?? []) candidates.push(alias);
  candidates.push(name);
  for (const key of meta.keys()) {
    const segments = key.split(':');
    const last = segments[segments.length - 1] ?? '';
    if (normKey(last) === wanted || normKey(key) === wanted) candidates.push(key);
  }
  for (const candidate of candidates) {
    const content = meta.get(candidate);
    if (content !== undefined) {
      const value = coerce(content, spec);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

// --- Tables -------------------------------------------------------------

interface TableData {
  // Header tables: rows keyed by their header text.
  headerRows: Array<Map<string, { text: string; cell: El }>>;
  headers: Map<string, El>;
  // Two-column tables: label to value.
  pairs: Map<string, { text: string; cell: El }>;
  // Columns by header, for array fields.
  columns: Map<string, Array<{ text: string; cell: El }>>;
}

function collectTables($: Api): TableData {
  const data: TableData = {
    headerRows: [],
    headers: new Map(),
    pairs: new Map(),
    columns: new Map(),
  };
  $('table').each((_, tableElement) => {
    const $table = $(tableElement);
    const rows: El[] = [];
    $table.find('tr').each((_, row) => {
      rows.push($(row));
    });
    if (rows.length === 0) return;

    const cellsOf = (row: El): El[] => {
      const cells: El[] = [];
      row.children('th, td').each((_, cell) => {
        cells.push($(cell));
      });
      return cells;
    };

    const firstCells = cellsOf(rows[0] as El);
    const headerCells = firstCells.filter((cell) => (cell.prop('tagName') as string) === 'TH');
    if (headerCells.length >= 2) {
      const headers = headerCells.map((cell) => collapse(cell.text()));
      headers.forEach((header, i) => {
        const key = normKey(header);
        if (key && !data.headers.has(key)) data.headers.set(key, headerCells[i] as El);
        if (key && !data.columns.has(key)) data.columns.set(key, []);
      });
      for (const row of rows.slice(1)) {
        const cells = cellsOf(row);
        if (cells.length === 0) continue;
        const record = new Map<string, { text: string; cell: El }>();
        headers.forEach((header, i) => {
          const cell = cells[i];
          if (!header || !cell) return;
          const entry = { text: collapse(cell.text()), cell };
          record.set(normKey(header), entry);
          data.columns.get(normKey(header))?.push(entry);
        });
        if (record.size > 0) data.headerRows.push(record);
      }
      return;
    }

    for (const row of rows) {
      const cells = cellsOf(row);
      if (cells.length === 2) {
        const label = collapse((cells[0] as El).text());
        const valueCell = cells[1] as El;
        if (label.length > 0 && label.length <= 80) {
          const key = normKey(label);
          if (!data.pairs.has(key)) data.pairs.set(key, { text: collapse(valueCell.text()), cell: valueCell });
        }
      }
    }
  });
  return data;
}

// --- Labelled text ------------------------------------------------------

interface TextHit {
  value: string;
  element: El;
}

function selectorFor($: Api, element: El): string {
  const tag = ((element.prop('tagName') as string | undefined) ?? '').toLowerCase();
  const id = element.attr('id');
  if (id && /^[A-Za-z][A-Za-z0-9_-]*$/.test(id)) {
    try {
      if ($(`#${id}`).length === 1) return `#${id}`;
    } catch {
      // An id the selector engine rejects falls through to the path.
    }
  }
  const classes = (element.attr('class') ?? '')
    .split(/\s+/)
    .filter((name) => /^[A-Za-z0-9_-]+$/.test(name));
  for (const name of classes) {
    try {
      if ($(`${tag}.${name}`).length === 1) return `${tag}.${name}`;
    } catch {
      // Keep walking; the structural path below always works.
    }
  }
  const parts: string[] = [];
  let current: El | null = element;
  while (current && parts.length < 8) {
    const currentTag = ((current.prop('tagName') as string | undefined) ?? '').toLowerCase();
    if (!currentTag || currentTag === 'html') break;
    const parent: El = current.parent();
    const siblings = parent.children(currentTag);
    let segment = currentTag;
    if (siblings.length > 1) {
      segment = `${currentTag}:nth-of-type(${siblings.index(current) + 1})`;
    }
    parts.unshift(segment);
    if (currentTag === 'body') break;
    const parentTag = ((parent.prop('tagName') as string | undefined) ?? '').toLowerCase();
    current = parentTag ? parent : null;
  }
  return parts.join(' > ');
}

// Label to value pairs from definition lists and from elements whose
// text reads "Label: value".
function collectLabelPairs($: Api): Map<string, TextHit[]> {
  const pairs = new Map<string, TextHit[]>();
  const add = (label: string, value: string, element: El): void => {
    const key = normKey(label);
    if (!key || !value) return;
    const list = pairs.get(key) ?? [];
    list.push({ value, element });
    pairs.set(key, list);
  };
  $('dl').each((_, list) => {
    const $list = $(list);
    $list.children('dt').each((_, term) => {
      const $term = $(term);
      const $value = $term.next('dd');
      if ($value.length > 0) add(collapse($term.text()), collapse($value.text()), $value);
    });
  });
  $('p, li, div, span, td, th, label, strong, b').each((_, element) => {
    const $element = $(element);
    if ($element.children().length > 3) return;
    const text = collapse($element.text());
    if (text.length < 3 || text.length > 300) return;
    const match = text.match(/^([^:]{1,60}):\s*(.+)$/s);
    if (match) add(match[1] as string, match[2] as string, $element);
  });
  return pairs;
}

// An element whose class, id or data attribute names the field: the
// most specific (shortest text) non-empty match wins, so a small price
// span beats the product card that contains it.
function findByName($: Api, name: string): TextHit | null {
  const wanted = normKey(name);
  let best: TextHit | null = null;
  $('[class], [id], [itemprop]').each((_, element) => {
    const $element = $(element);
    const names: string[] = [];
    const classAttr = $element.attr('class');
    if (classAttr) names.push(...tokensOf(classAttr));
    const id = $element.attr('id');
    if (id) names.push(...tokensOf(id));
    const prop = $element.attr('itemprop');
    if (prop) names.push(...tokensOf(prop));
    if (!names.some((token) => normKey(token) === wanted)) return;
    const value = collapse($element.text());
    if (!value) return;
    if (!best || value.length < best.value.length) best = { value, element: $element };
  });
  return best;
}

// A list under a heading that names the field, for array fields.
function findListFor($: Api, name: string): { values: string[]; element: El } | null {
  const wanted = normKey(name);
  let found: { values: string[]; element: El } | null = null;
  $('h1, h2, h3, h4, h5, h6').each((_, heading) => {
    if (found) return;
    if (normKey(collapse($(heading).text())) !== wanted) return;
    const lists = $(heading).parent().find('ul, ol').first();
    const list = lists.length > 0 ? lists : $(heading).nextAll('ul, ol').first();
    if (list.length === 0) return;
    const values: string[] = [];
    list.children('li').each((_, item) => {
      const text = collapse($(item).text());
      if (text) values.push(text);
    });
    if (values.length > 0) found = { values, element: list };
  });
  return found;
}

// --- Field resolution ---------------------------------------------------

interface Sources {
  jsonLd: Map<string, unknown[]>;
  micro: Map<string, unknown[]>;
  meta: Map<string, string>;
  tables: TableData;
  pairs: Map<string, TextHit[]>;
  $: Api;
  html: string;
  baseUrl: string;
  contactsCache?: ReturnType<typeof extractContacts>;
}

// Structured data does not always name a property the way a caller
// names the field. These aliases are the few renamings that are safe to
// assume: an availability property is where a stock field lives, in
// every vocabulary the extractor reads.
const KEY_ALIASES: Record<string, string[]> = {
  instock: ['availability'],
  stock: ['availability'],
  image: ['thumbnailurl'],
};

function keyCandidates(name: string): string[] {
  const wanted = normKey(name);
  return [wanted, ...(KEY_ALIASES[wanted] ?? [])];
}

function fromStructured(index: Map<string, unknown[]>, name: string, spec: FieldSpec): unknown {
  for (const key of keyCandidates(name)) {
    const candidates = index.get(key) ?? [];
    for (const candidate of candidates) {
      const value = coerce(candidate, spec);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function fromTable(tables: TableData, name: string, spec: FieldSpec): unknown {
  const wanted = normKey(name);
  if (spec.type === 'array') {
    const column = tables.columns.get(wanted);
    if (column && column.length > 0) {
      const value = coerce(
        column.map((entry) => entry.text),
        spec,
      );
      if (value !== undefined) return value;
    }
  }
  for (const row of tables.headerRows) {
    const entry = row.get(wanted);
    if (entry) {
      const value = coerce(entry.text, spec);
      if (value !== undefined) return value;
    }
  }
  const pair = tables.pairs.get(wanted);
  if (pair) {
    const value = coerce(pair.text, spec);
    if (value !== undefined) return value;
  }
  return undefined;
}

function tableElement(tables: TableData, name: string, spec: FieldSpec): El | null {
  const wanted = normKey(name);
  for (const row of tables.headerRows) {
    const entry = row.get(wanted);
    if (entry && coerce(entry.text, spec) !== undefined) return entry.cell;
  }
  const pair = tables.pairs.get(wanted);
  if (pair && coerce(pair.text, spec) !== undefined) return pair.cell;
  if (spec.type === 'array') {
    const column = tables.columns.get(wanted);
    if (column && column.length > 0) return (column[0] as { cell: El }).cell;
  }
  return null;
}

function fromText(sources: Sources, name: string, spec: FieldSpec, path: string, outcome: ExtractionOutcome): unknown {
  const wanted = normKey(name);
  const pairHits = sources.pairs.get(wanted) ?? [];
  for (const hit of pairHits) {
    const value = coerce(hit.value, spec);
    if (value !== undefined) {
      outcome.selectors[path] = selectorFor(sources.$, hit.element);
      return value;
    }
  }
  if (spec.type === 'array') {
    const list = findListFor(sources.$, name);
    if (list) {
      const value = coerce(list.values, spec);
      if (value !== undefined) {
        outcome.selectors[path] = selectorFor(sources.$, list.element);
        return value;
      }
    }
  }
  const named = findByName(sources.$, name);
  if (named) {
    const value = coerce(named.value, spec);
    if (value !== undefined) {
      outcome.selectors[path] = selectorFor(sources.$, named.element);
      return value;
    }
  }
  if (spec.type === 'string' && wanted === 'title') {
    const heading = sources.$('h1').first();
    if (heading.length > 0) {
      const value = coerce(collapse(heading.text()), spec);
      if (value !== undefined) {
        outcome.selectors[path] = selectorFor(sources.$, heading);
        return value;
      }
    }
  }
  return undefined;
}


// --- Caller-named locators and contact collection ----------------------

// The text a selector match carries: a content or value attribute
// when the element has one (meta and data elements), else its text,
// else an href or src for link and image fields.
function selectorValues($: Api, selector: string): string[] {
  const values: string[] = [];
  try {
    $(selector).each((_, element) => {
      const $element = $(element);
      const value =
        $element.attr('content') ??
        $element.attr('value') ??
        (collapse($element.text()) ||
          $element.attr('href') ||
          $element.attr('src') ||
          '');
      if (value && collapse(value)) values.push(collapse(value));
    });
  } catch {
    return [];
  }
  return values;
}

const MAX_REGEX_TEXT_CHARS = 200_000;

function regexValues(pageText: string, spec: FieldSpec): string[] {
  if (!spec.regex) return [];
  let pattern: RegExp;
  try {
    pattern = new RegExp(spec.regex, spec.type === 'array' ? 'g' : '');
  } catch {
    return [];
  }
  const text = pageText.slice(0, MAX_REGEX_TEXT_CHARS);
  const values: string[] = [];
  const pick = (match: RegExpExecArray): string | undefined => {
    if (spec.regexGroup !== undefined) return match[spec.regexGroup];
    return match.length > 1 ? match[1] : match[0];
  };
  if (spec.type === 'array') {
    for (const match of text.matchAll(pattern)) {
      const value = pick(match);
      if (value !== undefined && collapse(value)) values.push(collapse(value));
      if (values.length >= 500) break;
    }
  } else {
    const match = pattern.exec(text);
    const value = match ? pick(match) : undefined;
    if (value !== undefined && collapse(value)) values.push(collapse(value));
  }
  return values;
}

function collectValues(sources: Sources, kind: CollectKind): string[] {
  if (kind === 'links') {
    const links: string[] = [];
    const seen = new Set<string>();
    sources.$('a[href]').each((_, element) => {
      const href = (sources.$(element).attr('href') ?? '').trim();
      if (!href || /^(javascript|mailto|tel):/i.test(href)) return;
      try {
        const absolute = new URL(href, sources.baseUrl || 'https://example.invalid/').toString();
        if (!seen.has(absolute)) {
          seen.add(absolute);
          links.push(absolute);
        }
      } catch {
        // A malformed href is not a link worth reporting.
      }
    });
    return links;
  }
  const contacts = (sources.contactsCache ??= extractContacts(sources.html, sources.baseUrl));
  if (kind === 'emails') return contacts.emails;
  if (kind === 'phones') return contacts.phones;
  return contacts.socialLinks.map((link) => link.url);
}

// A field named for contacts collects them even without an explicit
// collect kind: "emails", "phone", "socialLinks" say what they want.
function collectKindForName(name: string): CollectKind | null {
  const wanted = normKey(name);
  if (wanted === 'email' || wanted === 'emails' || wanted === 'emailaddress' || wanted === 'emailaddresses') return 'emails';
  if (wanted === 'phone' || wanted === 'phones' || wanted === 'telephone' || wanted === 'phonenumber' || wanted === 'phonenumbers') return 'phones';
  if (wanted === 'social' || wanted === 'sociallinks' || wanted === 'socialprofiles' || wanted === 'profiles') return 'social';
  return null;
}

// Fills a leaf from the locator the caller named on the field, when
// they named one. Returns the source that filled it, or null when
// the field names no locator or the locator found nothing usable.
function fromLocator(
  sources: Sources,
  spec: FieldSpec,
  path: string,
  outcome: ExtractionOutcome,
): { source: FieldSource; value: unknown } | null {
  let values: string[] = [];
  let source: FieldSource | null = null;
  if (spec.selector) {
    values = selectorValues(sources.$, spec.selector);
    source = 'selector';
    if (values.length > 0) outcome.selectors[path] = spec.selector;
  } else if (spec.xpath) {
    try {
      values = evaluateXPath(sources.html, spec.xpath).map((node) => node.value).filter((value) => value !== '');
    } catch {
      values = [];
    }
    source = 'xpath';
  } else if (spec.regex) {
    values = regexValues(sources.$('body').text(), spec);
    source = 'regex';
  } else if (spec.collect) {
    values = collectValues(sources, spec.collect);
    source = 'contact';
  }
  if (!source || values.length === 0) return null;
  const value = spec.type === 'array' ? coerce(values, spec) : coerce(values[0] as string, spec);
  return value === undefined ? null : { source, value };
}

// Fills one leaf field from the sources in their fixed order. Returns
// true when a source filled it.
function fillLeaf(
  sources: Sources,
  name: string,
  spec: FieldSpec,
  path: string,
  outcome: ExtractionOutcome,
  target: Record<string, unknown>,
): boolean {
  const located = fromLocator(sources, spec, path, outcome);
  if (located) {
    target[name] = located.value;
    outcome.fieldSources[path] = located.source;
    return true;
  }
  const attempts: Array<{ source: FieldSource; run: () => unknown }> = [
    { source: 'json-ld', run: () => fromStructured(sources.jsonLd, name, spec) },
    { source: 'microdata', run: () => fromStructured(sources.micro, name, spec) },
    { source: 'meta', run: () => fromMeta(sources.meta, name, spec) },
    {
      source: 'table',
      run: () => {
        const value = fromTable(sources.tables, name, spec);
        if (value !== undefined) {
          const element = tableElement(sources.tables, name, spec);
          if (element) outcome.selectors[path] = selectorFor(sources.$, element);
        }
        return value;
      },
    },
    {
      source: 'contact',
      run: () => {
        const kind = collectKindForName(name);
        if (!kind) return undefined;
        const values = collectValues(sources, kind);
        if (values.length === 0) return undefined;
        return spec.type === 'array' ? coerce(values, spec) : coerce(values[0] as string, spec);
      },
    },
    { source: 'text', run: () => fromText(sources, name, spec, path, outcome) },
  ];
  for (const attempt of attempts) {
    const value = attempt.run();
    if (value !== undefined) {
      target[name] = value;
      outcome.fieldSources[path] = attempt.source;
      return true;
    }
  }
  target[name] = null;
  outcome.missing.push(path);
  return false;
}

// Picks the structured object (a JSON-LD document or a microdata item)
// that carries the most of an object field's subfields, and fills the
// subfields from that object alone.
function fillObjectFrom(
  docs: Record<string, unknown>[],
  fields: Record<string, FieldSpec>,
): Record<string, unknown> | null {
  let best: { doc: Record<string, unknown>; covered: number } | null = null;
  const wanted = Object.keys(fields).map((name) => keyCandidates(name));
  const walk = (value: unknown, depth: number): void => {
    if (depth > 4 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    const doc = value as Record<string, unknown>;
    const index = buildKeyIndex([doc]);
    const covered = wanted.filter((keys) => keys.some((key) => index.has(key))).length;
    if (covered > 0 && (!best || covered > best.covered)) best = { doc, covered };
    for (const inner of Object.values(doc)) walk(inner, depth + 1);
  };
  for (const doc of docs) walk(doc, 0);
  if (!best) return null;
  const chosen: { doc: Record<string, unknown>; covered: number } = best;
  if (chosen.covered < Math.ceil(wanted.length / 2)) return null;
  const index = buildKeyIndex([chosen.doc]);
  const out: Record<string, unknown> = {};
  for (const [subName, subSpec] of Object.entries(fields)) {
    if (subSpec.type === 'object' && subSpec.fields) {
      const nested = fillObjectFrom([chosen.doc], subSpec.fields);
      out[subName] = nested;
      continue;
    }
    const value = fromStructured(index, subName, subSpec);
    out[subName] = value === undefined ? null : value;
  }
  return out;
}


// --- Arrays of objects ---------------------------------------------------
//
// A list of records: products, rows, listings. The repeating element
// comes from the caller's selector or XPath when they named one, from
// structured data carrying an array under the field's name, from a
// table whose headers name the subfields, or from repeated elements
// classed with the field's name (products -> .product). Each record's
// subfields read inside that record alone, so values never bleed
// across items.

function recordFromFragment(fragmentHtml: string, fields: Record<string, FieldSpec>): Record<string, unknown> {
  const inner = extractFromHtml(fragmentHtml, { type: 'object', fields });
  const record: Record<string, unknown> = {};
  for (const name of Object.keys(fields)) {
    record[name] = inner.data[name] === undefined ? null : inner.data[name];
  }
  return record;
}

function recordsFromStructured(
  docs: Record<string, unknown>[],
  name: string,
  fields: Record<string, FieldSpec>,
): Record<string, unknown>[] | null {
  const index = buildKeyIndex(docs);
  for (const key of keyCandidates(name)) {
    for (const candidate of index.get(key) ?? []) {
      if (!Array.isArray(candidate)) continue;
      const objects = candidate.filter(
        (item): item is Record<string, unknown> =>
          item !== null && typeof item === 'object' && !Array.isArray(item),
      );
      if (objects.length === 0) continue;
      return objects.map((object) => {
        const objectIndex = buildKeyIndex([object]);
        const record: Record<string, unknown> = {};
        for (const [subName, subSpec] of Object.entries(fields)) {
          if (subSpec.type === 'object' && subSpec.fields) {
            record[subName] = fillObjectFrom([object], subSpec.fields);
          } else if (subSpec.type === 'array' && subSpec.items?.type === 'object' && subSpec.items.fields) {
            record[subName] = recordsFromStructured([object], subName, subSpec.items.fields);
          } else {
            const value = fromStructured(objectIndex, subName, subSpec);
            record[subName] = value === undefined ? null : value;
          }
        }
        return record;
      });
    }
  }
  return null;
}

function fillArrayOfObjects(
  sources: Sources,
  docs: { jsonLd: Record<string, unknown>[]; micro: Record<string, unknown>[] },
  name: string,
  spec: FieldSpec,
  path: string,
  outcome: ExtractionOutcome,
  target: Record<string, unknown>,
): void {
  const fields = spec.items?.fields as Record<string, FieldSpec>;
  const done = (records: Record<string, unknown>[], source: FieldSource): void => {
    target[name] = records;
    outcome.fieldSources[path] = source;
  };

  if (spec.selector) {
    const fragments: string[] = [];
    try {
      sources.$(spec.selector).each((_, element) => {
        const html = sources.$.html(element);
        if (html) fragments.push(html);
      });
    } catch {
      // An invalid selector was refused at schema validation when it
      // came through the API; a direct caller gets a miss, not a crash.
    }
    if (fragments.length > 0) {
      outcome.selectors[path] = spec.selector;
      done(fragments.slice(0, 500).map((fragment) => recordFromFragment(fragment, fields)), 'selector');
      return;
    }
  }
  if (spec.xpath) {
    let fragments: string[] = [];
    try {
      fragments = evaluateXPath(sources.html, spec.xpath).map((node) => node.html).filter((html) => html !== '');
    } catch {
      fragments = [];
    }
    if (fragments.length > 0) {
      done(fragments.slice(0, 500).map((fragment) => recordFromFragment(fragment, fields)), 'xpath');
      return;
    }
  }
  const fromJsonLd = recordsFromStructured(docs.jsonLd, name, fields);
  if (fromJsonLd) return done(fromJsonLd, 'json-ld');
  const fromMicro = recordsFromStructured(docs.micro, name, fields);
  if (fromMicro) return done(fromMicro, 'microdata');

  // A table whose headers name at least half the subfields: each row
  // is a record.
  const subNames = Object.keys(fields);
  const headerMatches = subNames.filter((subName) =>
    sources.tables.headerRows.some((row) => row.has(normKey(subName))),
  );
  if (sources.tables.headerRows.length > 0 && headerMatches.length >= Math.ceil(subNames.length / 2)) {
    const records = sources.tables.headerRows.map((row) => {
      const record: Record<string, unknown> = {};
      for (const [subName, subSpec] of Object.entries(fields)) {
        const entry = row.get(normKey(subName));
        const value = entry ? coerce(entry.text, subSpec) : undefined;
        record[subName] = value === undefined ? null : value;
      }
      return record;
    });
    return done(records, 'table');
  }

  // Repeated elements classed or id'd with the field's name or its
  // singular: .product elements for a products field.
  const variants = [name, name.replace(/ies$/i, 'y'), name.replace(/s$/i, '')]
    .map((variant) => normKey(variant))
    .filter((variant, index, all) => variant !== '' && all.indexOf(variant) === index);
  const fragments: string[] = [];
  sources.$('[class], [id]').each((_, element) => {
    const $element = sources.$(element);
    const names = [
      ...tokensOf($element.attr('class') ?? ''),
      ...tokensOf($element.attr('id') ?? ''),
    ].map((token) => normKey(token));
    if (!names.some((token) => variants.includes(token))) return;
    const html = sources.$.html(element);
    if (html) fragments.push(html);
  });
  // Nested matches (a .product inside a .products wrapper, both
  // matching) would double count; keep the smallest fragments, which
  // are the items, when one contains another.
  const items = fragments.filter(
    (fragment) => !fragments.some((other) => other !== fragment && fragment.includes(other)),
  );
  if (items.length >= 2) {
    return done(items.slice(0, 500).map((fragment) => recordFromFragment(fragment, fields)), 'text');
  }

  target[name] = null;
  outcome.missing.push(path);
}

function fillFields(
  sources: Sources,
  docs: { jsonLd: Record<string, unknown>[]; micro: Record<string, unknown>[] },
  fields: Record<string, FieldSpec>,
  prefix: string,
  outcome: ExtractionOutcome,
  target: Record<string, unknown>,
): void {
  for (const [name, spec] of Object.entries(fields)) {
    const path = prefix ? `${prefix}.${name}` : name;
    if (spec.type === 'array' && spec.items?.type === 'object' && spec.items.fields) {
      fillArrayOfObjects(sources, docs, name, spec, path, outcome, target);
      continue;
    }
    if (spec.type === 'object' && spec.fields) {
      const fromJsonLd = fillObjectFrom(docs.jsonLd, spec.fields);
      const fromMicro = fromJsonLd ? null : fillObjectFrom(docs.micro, spec.fields);
      const filled = fromJsonLd ?? fromMicro;
      if (filled) {
        target[name] = filled;
        const source: FieldSource = fromJsonLd ? 'json-ld' : 'microdata';
        // Record the source for every leaf the object fill produced,
        // and the misses it left.
        const record = (obj: Record<string, unknown>, subFields: Record<string, FieldSpec>, base: string): void => {
          for (const [subName, subSpec] of Object.entries(subFields)) {
            const subPath = `${base}.${subName}`;
            const value = obj[subName];
            if (subSpec.type === 'object' && subSpec.fields && value && typeof value === 'object') {
              record(value as Record<string, unknown>, subSpec.fields, subPath);
            } else if (value === null || value === undefined) {
              outcome.missing.push(subPath);
            } else {
              outcome.fieldSources[subPath] = source;
            }
          }
        };
        record(filled, spec.fields, path);
        continue;
      }
      // No structured object carried this field: resolve each subfield
      // on its own from every source.
      const sub: Record<string, unknown> = {};
      target[name] = sub;
      fillFields(sources, docs, spec.fields, path, outcome, sub);
      continue;
    }
    fillLeaf(sources, name, spec, path, outcome, target);
  }
}

// Runs the deterministic extraction over one page of HTML.
export function extractFromHtml(
  html: string,
  schema: ExtractionSchema,
  baseUrl = '',
): ExtractionOutcome {
  const $ = cheerio.load(html);
  const jsonLdDocs = collectJsonLd($);
  const microItems = collectMicrodata($);
  const meta = collectMeta($);
  // Scripts and styles carry no labelled text; removing them keeps the
  // text matching from reading code as if it were page copy. The JSON-LD
  // blocks are already collected above.
  $('script, style, noscript').remove();

  const sources: Sources = {
    jsonLd: buildKeyIndex(jsonLdDocs),
    micro: buildKeyIndex(microItems),
    meta,
    tables: collectTables($),
    pairs: collectLabelPairs($),
    $,
    html,
    baseUrl,
  };
  const outcome: ExtractionOutcome = { data: {}, fieldSources: {}, missing: [], selectors: {} };
  fillFields(sources, { jsonLd: jsonLdDocs, micro: microItems }, schema.fields, '', outcome, outcome.data);
  return outcome;
}

// Applies one CSS selector to a page and returns the matched elements'
// text (one entry per element), or null when the selector is invalid or
// matches nothing. Used by the recipe path.
export function selectText(html: string, selector: string): string[] | null {
  const $ = cheerio.load(html);
  try {
    const matched = $(selector);
    if (matched.length === 0) return null;
    const values: string[] = [];
    matched.each((_, element) => {
      const $element = $(element);
      const content = $element.attr('content');
      const value = content !== undefined ? content : collapse($element.text());
      if (value) values.push(value);
    });
    return values.length > 0 ? values : null;
  } catch {
    return null;
  }
}

// Coerces selector output for one field. Exported for the recipe path
// in the extraction service, which needs the same conversion rules as
// the deterministic engine.
export function coerceForSpec(values: string[], spec: FieldSpec): unknown {
  if (spec.type === 'array') return coerce(values, spec);
  return coerce(values[0] ?? '', spec);
}

// Whether a string parses as a CSS selector at all. Recipe saving
// checks this so a broken selector is refused at save time instead of
// failing quietly on every later extraction.
export function isValidSelector(selector: string): boolean {
  try {
    cheerio.load('<html><body></body></html>')(selector);
    return true;
  } catch {
    return false;
  }
}
