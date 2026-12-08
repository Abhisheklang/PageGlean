import { z } from 'zod';
import { ScrapeError } from '../guard/errors.js';

// The extraction schema a caller supplies: a deliberately small subset
// of JSON Schema. The top level is an object with named fields. A field
// is a string, a number, a boolean, an array of one scalar type, or a
// nested object with its own fields. Every field may carry a
// description, which the extractor uses as extra words to match against
// the page's labels. Anything outside this subset is refused with a
// message naming the problem, so a caller learns the shape from the
// error instead of from a silent empty result.

export type ScalarType = 'string' | 'number' | 'boolean';

export interface FieldSpec {
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  description?: string;
  items?: { type: ScalarType };
  fields?: Record<string, FieldSpec>;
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

const scalarType = z.enum(['string', 'number', 'boolean']);

type FieldSpecInput = {
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  description?: string;
  items?: { type: ScalarType };
  fields?: Record<string, FieldSpecInput>;
};

const fieldSpec: z.ZodType<FieldSpecInput> = z.lazy(() =>
  z
    .object({
      type: z.enum(['string', 'number', 'boolean', 'array', 'object']),
      description: z
        .string()
        .max(300, 'A field description is longer than 300 characters. Shorten it.')
        .optional(),
      items: z.object({ type: scalarType }).strict().optional(),
      fields: z.record(fieldName, fieldSpec).optional(),
    })
    .strict()
    .superRefine((spec, ctx) => {
      if (spec.type === 'array' && !spec.items) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'An array field needs an items type: "items": {"type": "string"}.',
        });
      }
      if (spec.type === 'object' && (!spec.fields || Object.keys(spec.fields).length === 0)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'An object field needs its own fields: "fields": {"name": {"type": "string"}}.',
        });
      }
      if (spec.type !== 'array' && spec.items) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Only an array field may carry items.',
        });
      }
      if (spec.type !== 'object' && spec.fields) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Only an object field may carry fields.',
        });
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
    if (spec.type === 'object' && spec.fields) {
      const inner = countFields(spec.fields, depth + 1);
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
