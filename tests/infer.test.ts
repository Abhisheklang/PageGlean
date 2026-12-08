import { describe, expect, it } from 'vitest';
import { inferSchemaFromHtml } from '../src/extract/infer.js';
import { fieldFromDescription, schemaFromDescriptions } from '../src/llm/schemas.js';
import { ARTICLE_HTML, PRODUCT_HTML } from './pages.js';

// Schema inference and plain-language field parsing, at the unit
// level. The product fixture carries the same facts in JSON-LD,
// microdata, a two-column table and a definition list, so the
// inferred schema shows which source each field came from by the
// values the later extraction round trip returns (in the API tests).

describe('inferSchemaFromHtml', () => {
  it('infers fields and types from the product page structured data', () => {
    const schema = inferSchemaFromHtml(PRODUCT_HTML);
    expect(schema).not.toBeNull();
    expect(schema?.fields.name).toEqual({ type: 'string' });
    expect(schema?.fields.offers).toEqual({
      type: 'object',
      fields: {
        price: { type: 'number' },
        availability: { type: 'string' },
      },
    });
    expect(schema?.fields.rating).toEqual({ type: 'number' });
    expect(schema?.fields.weight).toEqual({ type: 'string' });
    expect(schema?.fields.material).toEqual({ type: 'string' });
  });

  it('returns null for a page that declares no structured data', () => {
    expect(inferSchemaFromHtml(ARTICLE_HTML)).toBeNull();
  });

  it('never infers the same field twice when sources repeat a name', () => {
    const schema = inferSchemaFromHtml(PRODUCT_HTML);
    const names = Object.keys(schema?.fields ?? {});
    expect(names.filter((name) => name === 'name')).toHaveLength(1);
  });
});

describe('fieldFromDescription', () => {
  it('reads a measured quantity as a number', () => {
    expect(fieldFromDescription('the price')).toEqual({
      name: 'price',
      spec: { type: 'number', description: 'the price' },
    });
    expect(fieldFromDescription('the rating').spec.type).toBe('number');
  });

  it('reads a whether question as a boolean', () => {
    const field = fieldFromDescription('whether it is in stock');
    expect(field.name).toBe('inStock');
    expect(field.spec.type).toBe('boolean');
  });

  it('reads a list request as an array', () => {
    const field = fieldFromDescription('a list of colours');
    expect(field.name).toBe('colours');
    expect(field.spec).toEqual({
      type: 'array',
      items: { type: 'string' },
      description: 'a list of colours',
    });
  });

  it('reads a plain noun phrase as text', () => {
    const field = fieldFromDescription('the product name');
    expect(field.name).toBe('productName');
    expect(field.spec.type).toBe('string');
  });

  it('refuses a description that names nothing', () => {
    expect(() => fieldFromDescription('the')).toThrowError(/does not name a field/);
  });
});

describe('schemaFromDescriptions', () => {
  it('builds a valid schema and keeps repeated names apart', () => {
    const schema = schemaFromDescriptions(['the price', 'the price in euros', 'the name']);
    expect(Object.keys(schema.fields)).toEqual(['price', 'priceInEuros', 'name']);
    const again = schemaFromDescriptions(['the price', 'price']);
    expect(Object.keys(again.fields)).toEqual(['price', 'price2']);
  });
});
