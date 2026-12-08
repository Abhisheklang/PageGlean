import type { AppConfig } from '../config.js';
import { ScrapeError } from '../guard/errors.js';
import {
  leafPaths,
  parseExtractionSchema,
  specAtPath,
  type ExtractionSchema,
} from '../extract/schema.js';
import { fieldNameFrom } from '../extract/infer.js';
import { LlmError, chatComplete, jsonObjectFromText, llmConfigured, type ChatUsage } from './client.js';

// Schema building for the two features that propose a schema instead
// of taking one: schema inference (which starts from the page's own
// structured data) and plain-language extraction (which starts from
// the caller's field descriptions). Both have a deterministic route
// that always works, and a provider route that runs only when the
// operator configured a language model. A provider answer is used
// only when it validates as a schema in the supported subset and
// keeps the same fields; anything else falls back to the
// deterministic schema with a warning, and the response records
// which route produced the schema in schemaSource.

export interface SchemaBuild {
  schema: ExtractionSchema;
  schemaSource: 'deterministic' | 'provider';
  warnings: string[];
  usage?: ChatUsage;
  // The model that served the provider route, when it ran: the
  // caller's override when one was given, otherwise the configured
  // model. Absent on the deterministic route.
  model?: string;
}

// --- Plain-language descriptions, deterministic route -----------------

// The words that mark a described field as a number. The list is
// short on purpose: a description that names none of them is a text
// field, and the caller can always send a formal schema when the
// guess is wrong.
const NUMBER_WORDS = new Set([
  'price', 'cost', 'amount', 'rating', 'score', 'weight', 'count',
  'quantity', 'total', 'age', 'height', 'width', 'length', 'depth',
  'duration', 'distance', 'speed', 'temperature', 'volume',
]);

const NAME_FILLER = new Set([
  'the', 'a', 'an', 'of', 'it', 'is', 'its', 'whether', 'there',
  'has', 'have', 'been', 'was', 'are',
]);

interface DescribedField {
  name: string;
  spec: { type: 'string' | 'number' | 'boolean' | 'array'; items?: { type: 'string' | 'number' }; description: string };
}

// Turns one plain description into one field. The rules, in order:
// a description starting with "whether" is a yes or no field; one
// asking for a "list of" something is a list; one naming a measured
// quantity (see NUMBER_WORDS) is a number; anything else is text.
// The name is the description's own words with the articles and the
// question words removed, joined in camelCase.
export function fieldFromDescription(rawDescription: string): DescribedField {
  const description = rawDescription.trim().replace(/\.+$/, '');
  const lower = description.toLowerCase();
  const words = lower
    .replace(/['’]s\b/g, '')
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);

  let type: DescribedField['spec']['type'] = 'string';
  let itemType: 'string' | 'number' = 'string';
  let nameWords = words;

  if (words[0] === 'whether') {
    type = 'boolean';
    nameWords = words.slice(1).filter((word) => !NAME_FILLER.has(word));
    if (nameWords[nameWords.length - 1] === 'not' && nameWords[nameWords.length - 2] === 'or') {
      nameWords = nameWords.slice(0, -2);
    }
  } else if (words.includes('list')) {
    type = 'array';
    const listAt = words.indexOf('list');
    nameWords = words.slice(listAt + 1).filter((word) => word !== 'of' && !NAME_FILLER.has(word));
    if (nameWords.some((word) => NUMBER_WORDS.has(word) || word === 'numbers' || word === 'prices')) {
      itemType = 'number';
    }
  } else {
    nameWords = words.filter((word) => !NAME_FILLER.has(word));
    if (words.some((word) => NUMBER_WORDS.has(word))) type = 'number';
  }

  const name = fieldNameFrom(nameWords.join(' '));
  if (!name) {
    throw new ScrapeError(
      'INVALID_REQUEST',
      `The field description "${rawDescription}" does not name a field. Describe the field in words, for example "the price" or "whether it is in stock".`,
    );
  }
  return {
    name,
    spec: {
      type,
      ...(type === 'array' ? { items: { type: itemType } } : {}),
      description,
    },
  };
}

// Builds a schema from plain descriptions, deterministically. Two
// descriptions that reduce to the same name are kept apart with a
// number suffix, so nothing the caller asked for is dropped.
export function schemaFromDescriptions(descriptions: string[]): ExtractionSchema {
  const fields: Record<string, DescribedField['spec']> = {};
  const used = new Map<string, number>();
  for (const description of descriptions) {
    const field = fieldFromDescription(description);
    const seen = used.get(field.name) ?? 0;
    used.set(field.name, seen + 1);
    const name = seen === 0 ? field.name : `${field.name}${seen + 1}`;
    fields[name] = field.spec;
  }
  return parseExtractionSchema({ type: 'object', fields });
}

// --- Provider routes ----------------------------------------------------

// Validates a provider answer as a schema with exactly the expected
// number of leaf fields. A provider that invents or drops fields has
// not done the job it was asked for, so its answer is refused whole.
function providerSchema(content: string, expectedLeaves: number): ExtractionSchema | null {
  const object = jsonObjectFromText(content);
  if (!object) return null;
  try {
    const schema = parseExtractionSchema(object);
    return leafPaths(schema.fields).length === expectedLeaves ? schema : null;
  } catch {
    return null;
  }
}

const SCHEMA_SYSTEM_MESSAGE =
  'You work with extraction schemas for a web scraping tool. A schema is a JSON object of the form {"type": "object", "fields": {"name": {"type": "string"}}}. Field types are string, number, boolean, array (with "items": {"type": "string"}) and object (with its own "fields"). Answer with the JSON object only, no prose.';

// Plain-language extraction with a provider configured: the model
// builds the schema from the descriptions. Without one, or when its
// answer does not validate, the deterministic schema is used and the
// warning says why.
export async function buildSchemaFromDescriptions(
  config: AppConfig,
  descriptions: string[],
  model?: string,
): Promise<SchemaBuild> {
  const deterministic = schemaFromDescriptions(descriptions);
  if (!llmConfigured(config)) {
    return { schema: deterministic, schemaSource: 'deterministic', warnings: [] };
  }
  try {
    const result = await chatComplete(config, [
      { role: 'system', content: SCHEMA_SYSTEM_MESSAGE },
      {
        role: 'user',
        content:
          `Build an extraction schema for these fields, one field per description, keeping each description on its field as the "description":\n` +
          descriptions.map((description, index) => `${index + 1}. ${description}`).join('\n'),
      },
    ], undefined, model);
    const schema = providerSchema(result.content, descriptions.length);
    if (!schema) {
      return {
        schema: deterministic,
        schemaSource: 'deterministic',
        warnings: [
          'The language model provider answered, but its schema did not validate or changed the field count, so the deterministic schema was used.',
        ],
      };
    }
    return {
      schema,
      schemaSource: 'provider',
      warnings: [],
      ...(result.usage ? { usage: result.usage } : {}),
      model: result.model,
    };
  } catch (error) {
    return {
      schema: deterministic,
      schemaSource: 'deterministic',
      warnings: [
        `The language model provider could not build the schema, so the deterministic schema was used. ${error instanceof LlmError ? error.message : ''}`.trim(),
      ],
    };
  }
}

// Schema inference refinement: the model may rename the inferred
// fields and add descriptions. It may not add, drop or retype a
// field; an answer that does is refused and the deterministic schema
// stands, with a warning.
export async function refineInferredSchema(
  config: AppConfig,
  deterministic: ExtractionSchema,
  pageTitle: string | null,
  model?: string,
): Promise<SchemaBuild> {
  if (!llmConfigured(config)) {
    return { schema: deterministic, schemaSource: 'deterministic', warnings: [] };
  }
  const expectedLeaves = leafPaths(deterministic.fields).length;
  try {
    const result = await chatComplete(config, [
      { role: 'system', content: SCHEMA_SYSTEM_MESSAGE },
      {
        role: 'user',
        content:
          `Here is an extraction schema inferred from the structured data of a page${pageTitle ? ` titled "${pageTitle}"` : ''}. ` +
          `Return the same schema with clearer field names and a short "description" added to each field. ` +
          `Do not add or remove fields and do not change any type.\n${JSON.stringify(deterministic)}`,
      },
    ], undefined, model);
    const schema = providerSchema(result.content, expectedLeaves);
    if (!schema) {
      return {
        schema: deterministic,
        schemaSource: 'deterministic',
        warnings: [
          'The language model provider answered, but its schema did not validate or changed the fields, so the inferred schema was returned unchanged.',
        ],
      };
    }
    // Types must survive refinement leaf by leaf, in order.
    const typeSequence = (candidate: ExtractionSchema): string[] =>
      leafPaths(candidate.fields).map((path) => {
        const spec = specAtPath(candidate, path);
        if (!spec) return '';
        return spec.type === 'array' ? `array:${spec.items?.type ?? ''}` : spec.type;
      });
    if (JSON.stringify(typeSequence(deterministic)) !== JSON.stringify(typeSequence(schema))) {
      return {
        schema: deterministic,
        schemaSource: 'deterministic',
        warnings: [
          'The language model provider answered, but its schema did not keep the inferred fields, so the inferred schema was returned unchanged.',
        ],
      };
    }
    return {
      schema,
      schemaSource: 'provider',
      warnings: [],
      ...(result.usage ? { usage: result.usage } : {}),
      model: result.model,
    };
  } catch (error) {
    return {
      schema: deterministic,
      schemaSource: 'deterministic',
      warnings: [
        `The language model provider could not refine the schema, so the inferred schema was returned unchanged. ${error instanceof LlmError ? error.message : ''}`.trim(),
      ],
    };
  }
}
