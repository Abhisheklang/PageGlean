import { describe, expect, it } from 'vitest';
import { extractFromHtml } from '../src/extract/extract.js';
import { parseExtractionSchema, type ExtractionSchema } from '../src/extract/schema.js';
import { PRODUCT_HTML } from './pages.js';

// The deterministic extraction engine, tested against the product
// fixture, whose facts are spread across JSON-LD, microdata, meta
// tags, a table, a definition list, a headed list and a classed span.

const productSchema: ExtractionSchema = {
  type: 'object',
  fields: {
    title: { type: 'string' },
    name: { type: 'string' },
    price: { type: 'number' },
    inStock: { type: 'boolean' },
    rating: { type: 'number' },
    description: { type: 'string' },
    weight: { type: 'number' },
    material: { type: 'string' },
    colours: { type: 'array', items: { type: 'string' } },
    sku: { type: 'string' },
    warranty: { type: 'string' },
    offers: {
      type: 'object',
      fields: {
        price: { type: 'number' },
        inStock: { type: 'boolean' },
      },
    },
    specs: {
      type: 'object',
      fields: {
        weight: { type: 'number' },
        material: { type: 'string' },
      },
    },
  },
};

describe('deterministic extraction', () => {
  const outcome = extractFromHtml(PRODUCT_HTML, productSchema);

  it('fills each field from the source that carries it', () => {
    expect(outcome.data.name).toBe('Trail Boots');
    expect(outcome.fieldSources.name).toBe('json-ld');
    expect(outcome.data.price).toBe(129.95);
    expect(outcome.fieldSources.price).toBe('json-ld');
    expect(outcome.data.inStock).toBe(true);
    expect(outcome.fieldSources.inStock).toBe('json-ld');
    expect(outcome.data.rating).toBe(4.5);
    expect(outcome.fieldSources.rating).toBe('microdata');
    expect(outcome.data.title).toBe('Trail Boots at North Peak Supply');
    expect(outcome.fieldSources.title).toBe('meta');
    expect(outcome.data.description).toContain('Full-grain leather trail boots');
    expect(outcome.fieldSources.description).toBe('meta');
    expect(outcome.data.weight).toBe(1.2);
    expect(outcome.fieldSources.weight).toBe('table');
    expect(outcome.data.material).toBe('Full-grain leather');
    expect(outcome.fieldSources.material).toBe('text');
    expect(outcome.data.colours).toEqual(['Brown', 'Black', 'Sand']);
    expect(outcome.fieldSources.colours).toBe('text');
    expect(outcome.data.sku).toBe('TB-2041');
    expect(outcome.fieldSources.sku).toBe('text');
  });

  it('reports a field nothing carries as missing, with a null value', () => {
    expect(outcome.data.warranty).toBeNull();
    expect(outcome.missing).toContain('warranty');
  });

  it('fills a nested object from one structured object when one carries it', () => {
    expect(outcome.data.offers).toEqual({ price: 129.95, inStock: true });
    expect(outcome.fieldSources['offers.price']).toBe('json-ld');
    expect(outcome.fieldSources['offers.inStock']).toBe('json-ld');
  });

  it('resolves a nested object field by field when no structured object carries it', () => {
    expect(outcome.data.specs).toEqual({ weight: 1.2, material: 'Full-grain leather' });
    expect(outcome.fieldSources['specs.weight']).toBe('table');
    expect(outcome.fieldSources['specs.material']).toBe('text');
  });

  it('records a usable selector for element-backed fields', () => {
    expect(outcome.selectors.sku).toBe('span.sku');
    expect(typeof outcome.selectors.material).toBe('string');
    expect((outcome.selectors.material ?? '').length).toBeGreaterThan(0);
    expect(typeof outcome.selectors.weight).toBe('string');
  });

  it('never invents a value for a field the page does not carry', () => {
    const empty = extractFromHtml('<html><body><p>Nothing structured here.</p></body></html>', {
      type: 'object',
      fields: { price: { type: 'number' } },
    });
    expect(empty.data.price).toBeNull();
    expect(empty.missing).toEqual(['price']);
  });
});

describe('schema validation', () => {
  it('accepts the documented subset', () => {
    const schema = parseExtractionSchema({
      type: 'object',
      fields: {
        title: { type: 'string', description: 'The page title' },
        tags: { type: 'array', items: { type: 'string' } },
      },
    });
    expect(Object.keys(schema.fields)).toEqual(['title', 'tags']);
  });

  it('refuses a schema with no schema at all', () => {
    expect(() => parseExtractionSchema(undefined)).toThrow(/Send a schema field/);
  });

  it('refuses an array field without an items type', () => {
    expect(() =>
      parseExtractionSchema({ type: 'object', fields: { tags: { type: 'array' } } }),
    ).toThrow(/items/);
  });

  it('refuses fields outside the subset', () => {
    expect(() =>
      parseExtractionSchema({ type: 'object', fields: { when: { type: 'date' } } }),
    ).toThrow(/not in the supported subset/);
  });

  it('refuses unknown keys in a field spec', () => {
    expect(() =>
      parseExtractionSchema({
        type: 'object',
        fields: { title: { type: 'string', selector: '.x' } },
      }),
    ).toThrow(/not in the supported subset/);
  });

  it('refuses more fields than the limit', () => {
    const fields: Record<string, { type: 'string' }> = {};
    for (let i = 0; i < 51; i++) fields[`field${i}`] = { type: 'string' };
    expect(() => parseExtractionSchema({ type: 'object', fields })).toThrow(/more than the limit of 50/);
  });
});
