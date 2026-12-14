import { ScrapeError } from '../guard/errors.js';
import { fieldNameFrom } from './infer.js';
import { parseExtractionSchema, type ExtractionSchema, type FieldSpec } from './schema.js';

// Schema generator from an example: the caller shows one record in
// the shape they want back, and the schema is read off it. Types
// come from the example's own values: a number is a number field, a
// list of records is an array of objects whose fields are the union
// of the records' keys, a nested object is a nested object. A null
// or empty value carries no type, so it becomes a string field, the
// one type every page value can fill. Keys are turned into field
// names the schema accepts, with the original key kept as the field
// description when the name had to change, so label matching still
// sees the caller's own words.

const MAX_EXAMPLE_BYTES = 256 * 1024;

function specFromExampleValue(value: unknown, depth: number): FieldSpec {
  if (typeof value === 'number' && Number.isFinite(value)) return { type: 'number' };
  if (typeof value === 'boolean') return { type: 'boolean' };
  if (Array.isArray(value)) {
    const objects = value.filter(
      (item): item is Record<string, unknown> =>
        item !== null && typeof item === 'object' && !Array.isArray(item),
    );
    if (objects.length > 0 && objects.length === value.length && depth < 4) {
      return { type: 'array', items: { type: 'object', fields: fieldsFromExample(objects, depth + 1) } };
    }
    const scalar = value.find((item) => item !== null && typeof item !== 'object');
    if (typeof scalar === 'number') return { type: 'array', items: { type: 'number' } };
    if (typeof scalar === 'boolean') return { type: 'array', items: { type: 'boolean' } };
    return { type: 'array', items: { type: 'string' } };
  }
  if (value !== null && typeof value === 'object' && depth < 4) {
    const fields = fieldsFromExample([value as Record<string, unknown>], depth + 1);
    if (Object.keys(fields).length > 0) return { type: 'object', fields };
  }
  return { type: 'string' };
}

function fieldsFromExample(
  records: Array<Record<string, unknown>>,
  depth: number,
): Record<string, FieldSpec> {
  const fields: Record<string, FieldSpec> = {};
  const seen = new Map<string, number>();
  for (const record of records) {
    for (const [key, value] of Object.entries(record)) {
      const baseName = fieldNameFrom(key);
      if (!baseName) continue;
      if (fields[baseName]) continue;
      const count = seen.get(baseName) ?? 0;
      seen.set(baseName, count + 1);
      const name = count === 0 ? baseName : `${baseName}${count + 1}`;
      const spec = specFromExampleValue(value, depth);
      if (name !== key) spec.description = key;
      fields[name] = spec;
    }
  }
  return fields;
}

export function schemaFromExample(example: unknown): ExtractionSchema {
  if (example === undefined || example === null) {
    throw new ScrapeError(
      'INVALID_REQUEST',
      'Send an example object in the shape you want back, for example {"example": {"title": "Boots", "price": 129.95}}.',
    );
  }
  if (JSON.stringify(example)?.length > MAX_EXAMPLE_BYTES) {
    throw new ScrapeError('INVALID_REQUEST', 'The example is larger than 256 KB. Send one record, not a dataset.');
  }
  // A list example means the caller wants a list of records: it
  // becomes one array-of-objects field named items, unless the list
  // holds scalars, which becomes one array field.
  if (Array.isArray(example)) {
    return parseExtractionSchema({
      type: 'object',
      fields: { items: specFromExampleValue(example, 1) },
    });
  }
  if (typeof example !== 'object') {
    throw new ScrapeError(
      'INVALID_REQUEST',
      'The example must be an object (one record) or a list of records, so field names can be read from its keys.',
    );
  }
  const fields = fieldsFromExample([example as Record<string, unknown>], 1);
  if (Object.keys(fields).length === 0) {
    throw new ScrapeError(
      'INVALID_REQUEST',
      'The example object has no usable keys. Send one record with named fields, for example {"title": "Boots", "price": 129.95}.',
    );
  }
  return parseExtractionSchema({ type: 'object', fields });
}
