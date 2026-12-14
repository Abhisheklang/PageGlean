import * as cheerio from 'cheerio';
import { z } from 'zod';
import { ScrapeError } from '../guard/errors.js';
import { XPathError, parseXPath } from './xpath.js';

// The extraction schema a caller supplies: a deliberately small subset
// of JSON Schema. The top level is an object with named fields. A field
// is a string, a number, a boolean, an array (of one scalar type, or
// of objects with their own fields), or a nested object with its own
// fields. Every field may carry a description, which the extractor
// uses as extra words to match against the page's labels.
//
// A field may also say exactly where its value lives, instead of
// leaving the extractor to match labels: a CSS selector, an XPath, or
// a regular expression over the page text. An array-of-objects field
// names the repeating element with a selector or XPath on the field,
// and each subfield then reads inside one item element, by its own
// selector, XPath or regex, or by label matching inside the item.
// A field may instead collect the page's published contacts with
// collect: 'emails', 'phones', 'social' or 'links'.
//
// Anything outside this subset is refused with a message naming the
// problem, so a caller learns the shape from the error instead of
// from a silent empty result.

export type ScalarType = 'string' | 'number' | 'boolean';

export type CollectKind = 'emails' | 'phones' | 'social' | 'links';

export interface ItemSpec {
  type: ScalarType | 'object';
  fields?: Record<string, FieldSpec>;
}

export interface FieldSpec {
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  description?: string;
  items?: ItemSpec;
  fields?: Record<string, FieldSpec>;
  // Where the value lives, when the caller knows: one of these is
  // tried before the label-matching sources, and the field's source
  // records which one filled it.
  selector?: string;
  xpath?: string;
  regex?: string;
  // Which capture group of the regex is the value. Defaults to the
  // first group when the pattern has one, else the whole match.
  regexGroup?: number;
  collect?: CollectKind;
}

export interface ExtractionSchema {
  type: 'object';
  fields: Record<string, FieldSpec>;
}

const MAX_FIELDS = 50;
const MAX_DEPTH = 4;
const MAX_SCHEMA_BYTES = 64 * 1024;

const fieldName = z
  .string()
  .min(1, 'A field name is empty.')
  .max(64, 'A field name is longer than 64 characters. Shorten it.')
  .regex(
    /^[A-Za-z_][A-Za-z0-9_-]*$/,
    'A field name must start with a letter or underscore and use only letters, numbers, dashes and underscores.',
  );

type FieldSpecInput = {
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  description?: string;
  items?: { type: ScalarType | 'object'; fields?: Record<string, FieldSpecInput> };
  fields?: Record<string, FieldSpecInput>;
  selector?: string;
  xpath?: string;
  regex?: string;
  regexGroup?: number;
  collect?: CollectKind;
};

// A regex with a quantified group inside a quantified group can take
// exponential time on page text the caller does not control. The
// check is a heuristic, not a proof, and it is paired with a cap on
// the text the regex runs over in the extractor.
export function regexLooksUnsafe(pattern: string): boolean {
  return /\([^)]*[+*][^)]*\)[+*{]/.test(pattern) || /\(\.\*\)[+*]/.test(pattern);
}

const fieldSpec: z.ZodType<FieldSpecInput> = z.lazy(() =>
  z
    .object({
      type: z.enum(['string', 'number', 'boolean', 'array', 'object']),
      description: z
        .string()
        .max(300, 'A field description is longer than 300 characters. Shorten it.')
        .optional(),
      items: z
        .object({
          type: z.enum(['string', 'number', 'boolean', 'object']),
          fields: z.record(fieldName, fieldSpec).optional(),
        })
        .strict()
        .optional(),
      fields: z.record(fieldName, fieldSpec).optional(),
      selector: z
        .string()
        .min(1, 'A selector is empty.')
        .max(500, 'A selector is longer than 500 characters. Shorten it.')
        .optional(),
      xpath: z
        .string()
        .min(1, 'An XPath is empty.')
        .max(500, 'An XPath is longer than 500 characters. Shorten it.')
        .optional(),
      regex: z
        .string()
        .min(1, 'A regex is empty.')
        .max(500, 'A regex is longer than 500 characters. Shorten it.')
        .optional(),
      regexGroup: z.number().int().min(0).max(20).optional(),
      collect: z.enum(['emails', 'phones', 'social', 'links']).optional(),
    })
    .strict()
    .superRefine((spec, ctx) => {
      const issue = (message: string): void => {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      };
      if (spec.type === 'array' && !spec.items) {
        issue('An array field needs an items type: "items": {"type": "string"}, or {"type": "object", "fields": {...}} for a list of records.');
      }
      if (spec.items?.type === 'object' && (!spec.items.fields || Object.keys(spec.items.fields).length === 0)) {
        issue('An array of objects needs the object fields: "items": {"type": "object", "fields": {"name": {"type": "string"}}}.');
      }
      if (spec.items && spec.items.type !== 'object' && spec.items.fields) {
        issue('Only object items may carry fields.');
      }
      if (spec.type === 'object' && (!spec.fields || Object.keys(spec.fields).length === 0)) {
        issue('An object field needs its own fields: "fields": {"name": {"type": "string"}}.');
      }
      if (spec.type !== 'array' && spec.items) {
        issue('Only an array field may carry items.');
      }
      if (spec.type !== 'object' && spec.fields) {
        issue('Only an object field may carry fields.');
      }
      const locators = [spec.selector, spec.xpath, spec.regex, spec.collect].filter(
        (value) => value !== undefined,
      );
      if (locators.length > 1) {
        issue('A field may carry only one of selector, xpath, regex or collect: each names a different place the value lives.');
      }
      if (spec.regexGroup !== undefined && spec.regex === undefined) {
        issue('regexGroup only applies with a regex.');
      }
      if (spec.selector !== undefined) {
        try {
          cheerio.load('<html><body></body></html>')(spec.selector);
        } catch {
          issue('The selector is not valid CSS. Check it for an unbalanced bracket or quote.');
        }
      }
      if (spec.xpath !== undefined) {
        try {
          parseXPath(spec.xpath);
        } catch (error) {
          issue(`The XPath is not usable: ${error instanceof XPathError ? error.message : 'it does not parse'}.`);
        }
      }
      if (spec.regex !== undefined) {
        try {
          new RegExp(spec.regex);
        } catch {
          issue('The regex does not compile. Check it for an unbalanced bracket or parenthesis.');
        }
        if (regexLooksUnsafe(spec.regex)) {
          issue('The regex nests a quantified group inside a quantified group, which can hang on page text. Rewrite it without the nested quantifier.');
        }
      }
      if (spec.collect !== undefined && spec.type !== 'array' && spec.type !== 'string') {
        issue('A collect field is an array of strings (or one string for the first match): set "type": "array", "items": {"type": "string"}.');
      }
    }),
);

const schemaShape = z
  .object({
    type: z.literal('object'),
    fields: z.record(fieldName, fieldSpec),
  })
  .strict();

function countFields(fields: Record<string, FieldSpec>, depth: number): { count: number; depth: number } {
  let count = 0;
  let maxDepth = depth;
  for (const spec of Object.values(fields)) {
    count += 1;
    const nested =
      spec.type === 'object' && spec.fields
        ? spec.fields
        : spec.type === 'array' && spec.items?.type === 'object'
          ? spec.items.fields
          : undefined;
    if (nested) {
      const inner = countFields(nested, depth + 1);
      count += inner.count;
      maxDepth = Math.max(maxDepth, inner.depth);
    }
  }
  return { count, depth: maxDepth };
}

// Validates a caller-supplied schema and returns it in the internal
// shape. Throws a ScrapeError with a caller-readable message on any
// problem.
export function parseExtractionSchema(input: unknown): ExtractionSchema {
  if (input === undefined || input === null) {
    throw new ScrapeError(
      'INVALID_REQUEST',
      'Send a schema field holding an object like {"type": "object", "fields": {"title": {"type": "string"}}}.',
    );
  }
  if (JSON.stringify(input)?.length > MAX_SCHEMA_BYTES) {
    throw new ScrapeError('INVALID_REQUEST', 'The schema is larger than 64 KB. Send a smaller schema.');
  }
  const parsed = schemaShape.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => {
        const where = issue.path.length > 0 ? `at ${issue.path.join('.')}` : 'at the top level';
        return `${issue.message} (${where})`;
      })
      .join(' ');
    throw new ScrapeError('INVALID_REQUEST', `The schema is not in the supported subset. ${detail}`);
  }
  const schema = parsed.data as ExtractionSchema;
  if (Object.keys(schema.fields).length === 0) {
    throw new ScrapeError('INVALID_REQUEST', 'The schema has no fields. Add at least one field to extract.');
  }
  const { count, depth } = countFields(schema.fields, 1);
  if (count > MAX_FIELDS) {
    throw new ScrapeError(
      'INVALID_REQUEST',
      `The schema names ${count} fields, more than the limit of ${MAX_FIELDS}. Split the extraction into two calls.`,
    );
  }
  if (depth > MAX_DEPTH) {
    throw new ScrapeError(
      'INVALID_REQUEST',
      `The schema nests objects ${depth} levels deep, more than the limit of ${MAX_DEPTH}. Flatten the deepest object.`,
    );
  }
  return schema;
}

// Every field path in the schema, in declaration order, with dot
// notation for nested fields ("specs.weight"). Object fields appear as
// their leaf paths; the object itself is not a leaf.
export function leafPaths(fields: Record<string, FieldSpec>, prefix = ''): string[] {
  const paths: string[] = [];
  for (const [name, spec] of Object.entries(fields)) {
    const path = prefix ? `${prefix}.${name}` : name;
    if (spec.type === 'object' && spec.fields) {
      paths.push(...leafPaths(spec.fields, path));
    } else {
      paths.push(path);
    }
  }
  return paths;
}

export function specAtPath(schema: ExtractionSchema, path: string): FieldSpec | undefined {
  let fields: Record<string, FieldSpec> | undefined = schema.fields;
  let spec: FieldSpec | undefined;
  for (const part of path.split('.')) {
    spec = fields?.[part];
    if (!spec) return undefined;
    fields = spec.fields;
  }
  return spec;
}
