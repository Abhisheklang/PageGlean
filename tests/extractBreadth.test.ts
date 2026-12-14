import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractContacts } from '../src/extract/contacts.js';
import { extractFromHtml } from '../src/extract/extract.js';
import { schemaFromExample } from '../src/extract/fromExample.js';
import { inferSchemaFromHtml } from '../src/extract/infer.js';
import { parseExtractionSchema } from '../src/extract/schema.js';
import { evaluateXPath } from '../src/extract/xpath.js';
import { fillMissingWithLlm } from '../src/llm/fill.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

// Extraction breadth: XPath and regex fields, CSS selector fields,
// arrays of objects, a schema generator from an example, contact and
// social extraction, and the opt-in LLM-filled mode with per-field
// provenance. Deterministic extraction stays the default throughout.

const SHOP_HTML = `<html><head><title>North Peak</title></head><body>
  <div class="product"><h3 class="name">Trail Boots</h3><span class="price">129.95</span></div>
  <div class="product"><h3 class="name">Rain Hat</h3><span class="price">25</span></div>
  <p>SKU: TB-2041. Questions: sales [at] example.com or +1 415 555 0132.</p>
  <a href="https://github.com/example">GitHub</a>
  <a href="https://www.linkedin.com/company/example">LinkedIn</a>
  <a href="mailto:help@example.com">Mail us</a>
  <address>12 Trail Road, Boulder, CO</address>
</body></html>`;

describe('XPath fields', () => {
  it('evaluates the supported subset', () => {
    expect(evaluateXPath(SHOP_HTML, "//div[@class='product'][2]/h3").map((n) => n.value)).toEqual([
      'Rain Hat',
    ]);
    expect(
      evaluateXPath(SHOP_HTML, "//span[contains(@class,'price')]").map((n) => n.value),
    ).toEqual(['129.95', '25']);
    expect(evaluateXPath(SHOP_HTML, '//a/@href').map((n) => n.value)).toContain(
      'https://github.com/example',
    );
    expect(evaluateXPath(SHOP_HTML, "//h3[text()='Trail Boots']").map((n) => n.value)).toEqual([
      'Trail Boots',
    ]);
    expect(evaluateXPath(SHOP_HTML, '//div[last()]/h3').map((n) => n.value)).toEqual(['Rain Hat']);
  });

  it('refuses XPath outside the subset at schema validation', () => {
    expect(() =>
      parseExtractionSchema({
        type: 'object',
        fields: { x: { type: 'string', xpath: '//div/following-sibling::span' } },
      }),
    ).toThrow(/XPath is not usable/);
  });

  it('fills fields by XPath, regex and selector, recording each source', () => {
    const schema = parseExtractionSchema({
      type: 'object',
      fields: {
        firstPrice: { type: 'number', xpath: "//div[@class='product'][1]/span" },
        sku: { type: 'string', regex: 'SKU:\\s*([A-Z]+-\\d+)' },
        prices: { type: 'array', items: { type: 'number' }, selector: '.product .price' },
      },
    });
    const outcome = extractFromHtml(SHOP_HTML, schema);
    expect(outcome.data).toEqual({ firstPrice: 129.95, sku: 'TB-2041', prices: [129.95, 25] });
    expect(outcome.fieldSources).toEqual({
      firstPrice: 'xpath',
      sku: 'regex',
      prices: 'selector',
    });
  });

  it('refuses a regex with nested quantifiers', () => {
    expect(() =>
      parseExtractionSchema({
        type: 'object',
        fields: { x: { type: 'string', regex: '(a+)+$' } },
      }),
    ).toThrow(/nested quantifier/);
  });
});

describe('arrays of objects', () => {
  it('reads records from a repeating element, subfields scoped per item', () => {
    const schema = parseExtractionSchema({
      type: 'object',
      fields: {
        products: {
          type: 'array',
          selector: '.product',
          items: {
            type: 'object',
            fields: {
              name: { type: 'string', selector: '.name' },
              price: { type: 'number', xpath: "//span[@class='price']" },
            },
          },
        },
      },
    });
    const outcome = extractFromHtml(SHOP_HTML, schema);
    expect(outcome.data.products).toEqual([
      { name: 'Trail Boots', price: 129.95 },
      { name: 'Rain Hat', price: 25 },
    ]);
    expect(outcome.fieldSources.products).toBe('selector');
  });

  it('reads records from JSON-LD and from a table without a selector', () => {
    const jsonLd = `<html><head><script type="application/ld+json">
      {"@type":"ItemList","products":[{"name":"Boots","price":10},{"name":"Hat","price":5}]}
      </script></head><body><p>x</p></body></html>`;
    const schema = parseExtractionSchema({
      type: 'object',
      fields: {
        products: {
          type: 'array',
          items: {
            type: 'object',
            fields: { name: { type: 'string' }, price: { type: 'number' } },
          },
        },
      },
    });
    const fromLd = extractFromHtml(jsonLd, schema);
    expect(fromLd.data.products).toEqual([
      { name: 'Boots', price: 10 },
      { name: 'Hat', price: 5 },
    ]);
    expect(fromLd.fieldSources.products).toBe('json-ld');

    const table = `<html><body><table>
      <tr><th>Name</th><th>Price</th></tr>
      <tr><td>Boots</td><td>10</td></tr><tr><td>Hat</td><td>5</td></tr>
      </table></body></html>`;
    const fromTable = extractFromHtml(table, schema);
    expect(fromTable.data.products).toEqual([
      { name: 'Boots', price: 10 },
      { name: 'Hat', price: 5 },
    ]);
    expect(fromTable.fieldSources.products).toBe('table');
  });

  it('finds repeated elements classed with the singular field name', () => {
    const schema = parseExtractionSchema({
      type: 'object',
      fields: {
        products: {
          type: 'array',
          items: {
            type: 'object',
            fields: { name: { type: 'string', selector: '.name' } },
          },
        },
      },
    });
    const outcome = extractFromHtml(SHOP_HTML, schema);
    expect(outcome.data.products).toEqual([{ name: 'Trail Boots' }, { name: 'Rain Hat' }]);
  });
});

describe('schema generator from an example', () => {
  it('reads types, nesting and record lists off the example', () => {
    const schema = schemaFromExample({
      title: 'Boots',
      price: 129.95,
      inStock: true,
      tags: ['leather'],
      offers: [{ shop: 'North Peak', price: 129.95 }],
      specs: { weight: 1.2 },
      'release date': '2026-01-01',
    });
    expect(schema.fields.title).toEqual({ type: 'string' });
    expect(schema.fields.price).toEqual({ type: 'number' });
    expect(schema.fields.inStock).toEqual({ type: 'boolean' });
    expect(schema.fields.tags).toEqual({ type: 'array', items: { type: 'string' } });
    expect(schema.fields.offers?.items?.type).toBe('object');
    expect(schema.fields.specs?.type).toBe('object');
    expect(schema.fields.releaseDate?.description).toBe('release date');
  });

  it('extracts with the generated schema', () => {
    const schema = schemaFromExample({ products: [{ name: 'x', price: 1 }] });
    const outcome = extractFromHtml(SHOP_HTML, {
      ...schema,
      fields: {
        products: {
          ...(schema.fields.products as object),
          selector: '.product',
        } as never,
      },
    });
    expect(outcome.data.products).toEqual([
      { name: 'Trail Boots', price: 129.95 },
      { name: 'Rain Hat', price: 25 },
    ]);
  });

  it('infers an array-of-objects schema from structured data', () => {
    const html = `<html><head><script type="application/ld+json">
      {"@type":"ItemList","products":[{"name":"Boots","price":10}]}
      </script></head><body></body></html>`;
    const schema = inferSchemaFromHtml(html);
    expect(schema?.fields.products?.items?.type).toBe('object');
    expect(schema?.fields.products?.items?.fields?.price).toEqual({ type: 'number' });
  });
});

describe('contact and social extraction', () => {
  it('collects emails, phones, social links and addresses the page publishes', () => {
    const contacts = extractContacts(SHOP_HTML, 'https://example.com/');
    expect(contacts.emails).toEqual(['help@example.com', 'sales@example.com']);
    expect(contacts.phones).toEqual(['+1 415 555 0132']);
    expect(contacts.socialLinks).toEqual([
      { platform: 'github', url: 'https://github.com/example' },
      { platform: 'linkedin', url: 'https://www.linkedin.com/company/example' },
    ]);
    expect(contacts.addresses).toContain('12 Trail Road, Boulder, CO');
  });

  it('fills collect fields and contact-named fields with contact provenance', () => {
    const schema = parseExtractionSchema({
      type: 'object',
      fields: {
        emails: { type: 'array', items: { type: 'string' } },
        phones: { type: 'array', items: { type: 'string' }, collect: 'phones' },
        socialLinks: { type: 'array', items: { type: 'string' } },
      },
    });
    const outcome = extractFromHtml(SHOP_HTML, schema, 'https://example.com/');
    expect(outcome.data.emails).toEqual(['help@example.com', 'sales@example.com']);
    expect(outcome.data.phones).toEqual(['+1 415 555 0132']);
    expect(outcome.data.socialLinks).toContain('https://github.com/example');
    expect(outcome.fieldSources.emails).toBe('contact');
  });
});

describe('LLM-filled mode', () => {
  const schema = parseExtractionSchema({
    type: 'object',
    fields: {
      name: { type: 'string', selector: '.name' },
      warranty: { type: 'string', description: 'the warranty period' },
      rating: { type: 'number' },
    },
  });
  const html = `<html><body><h3 class="name">Trail Boots</h3>
    <p>Covered by a two year warranty. Rated four point five by walkers.</p></body></html>`;

  it('fills only missing fields, marks provenance, type-checks values', async () => {
    const config = testConfig({
      llm: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'stub-model' },
    });
    const outcome = extractFromHtml(html, schema);
    expect(outcome.missing).toContain('warranty');
    const fill = await fillMissingWithLlm(config, html, schema, outcome, {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    name: 'Model Name',
                    warranty: 'two years',
                    rating: 'not a number',
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
      }),
    });
    // The deterministic name stands; only the missing warranty was
    // filled, and the ill-typed rating stayed missing.
    expect(outcome.data.name).toBe('Trail Boots');
    expect(outcome.data.warranty).toBe('two years');
    expect(outcome.data.rating).toBeNull();
    expect(outcome.fieldSources.warranty).toBe('llm-filled');
    expect(outcome.fieldSources.name).toBe('selector');
    expect(fill.fields).toEqual(['warranty']);
    expect(fill.model).toBe('stub-model');
    expect(fill.warnings.join(' ')).toContain('rating');
  });

  it('fails plainly with no provider configured', async () => {
    const outcome = extractFromHtml(html, schema);
    await expect(fillMissingWithLlm(testConfig({}), html, schema, outcome)).rejects.toThrow(
      /no language model provider is configured/,
    );
  });
});

describe('the extract endpoint with the new inputs', () => {
  let app: RunningApp;
  let llmApp: RunningApp;
  let llmServer: Server;

  beforeAll(async () => {
    llmServer = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(chunk as Buffer));
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ warranty: 'two years' }) } }],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => llmServer.listen(0, '127.0.0.1', resolve));
    const address = llmServer.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    app = await listenApp(
      testConfig({
        allowPrivateAddresses: true,
        rateLimitMax: 100_000,
        dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-extract-breadth-')),
      }),
    );
    llmApp = await listenApp(
      testConfig({
        allowPrivateAddresses: true,
        rateLimitMax: 100_000,
        dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-extract-llm-')),
        llm: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'stub-key', model: 'stub-model' },
      }),
    );
  });

  afterAll(async () => {
    await app.close();
    await llmApp.close();
    await new Promise<void>((resolve) => llmServer.close(() => resolve()));
  });

  it('extracts from raw HTML with an example schema and contacts', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/extract', {
      html: SHOP_HTML,
      baseUrl: 'https://example.com/',
      example: { sku: 'TB-2041' },
      collectContacts: true,
    });
    expect(status).toBe(200);
    expect(json.extractionMode).toBe('deterministic');
    expect(json.contacts.emails).toContain('help@example.com');
    expect(json.contacts.socialLinks[0].platform).toBe('github');
  });

  it('generates a schema from an example on infer-schema', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/infer-schema', {
      example: { title: 'x', price: 1, offers: [{ shop: 'a' }] },
    });
    expect(status).toBe(200);
    expect(json.schema.fields.price).toEqual({ type: 'number' });
    expect(json.schema.fields.offers.items.type).toBe('object');
  });

  it('refuses LLM-filled mode plainly when no provider is configured', async () => {
    const { status, json } = await postJson(app.baseUrl, '/api/extract', {
      html: SHOP_HTML,
      schema: { type: 'object', fields: { warranty: { type: 'string' } } },
      mode: 'llm-filled',
    });
    expect(status).toBe(501);
    expect(json.error.code).toBe('MODEL_NOT_CONFIGURED');
    expect(json.error.message).toContain('deterministic');
  });

  it('labels LLM-filled values in the response when the mode is asked for', async () => {
    const { status, json } = await postJson(llmApp.baseUrl, '/api/extract', {
      html: '<html><body><h3 class="name">Boots</h3><p>Two year warranty.</p></body></html>',
      schema: {
        type: 'object',
        fields: {
          name: { type: 'string', selector: '.name' },
          warranty: { type: 'string' },
        },
      },
      mode: 'llm-filled',
    });
    expect(status).toBe(200);
    expect(json.extractionMode).toBe('llm-filled');
    expect(json.data).toEqual({ name: 'Boots', warranty: 'two years' });
    expect(json.fieldSources).toEqual({ name: 'selector', warranty: 'llm-filled' });
    expect(json.llmFill.fields).toEqual(['warranty']);
    expect(json.warnings.join(' ')).toContain('LLM-filled mode');
  });
});
