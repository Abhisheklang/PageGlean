import { describe, expect, it } from 'vitest';
import { extractContent } from '../src/clean/convert.js';
import { ARTICLE_HTML, TABLE_HTML } from './pages.js';

const BASE = 'http://fixture.local';

describe('extractContent on the article fixture', () => {
  const result = extractContent(ARTICLE_HTML, `${BASE}/article`);

  it('reads the title and description from the head', () => {
    expect(result.title).toBe('The Fixture Times - Gardens of the North');
    expect(result.description).toBe('A fixture article about northern gardens.');
  });

  it('keeps the article body', () => {
    expect(result.markdown).toContain('# Gardens of the North');
    expect(result.markdown).toContain('Soil is the whole argument.');
    expect(result.markdown).toContain('Kale and chard');
  });

  it('drops navigation, cookie banner, sidebar and footer', () => {
    expect(result.markdown).not.toContain('accept cookies');
    expect(result.markdown).not.toContain('Sidebar promo text');
    expect(result.markdown).not.toContain('Footer legal text');
    expect(result.markdown).not.toContain('Weather');
  });

  it('collects absolute links without fragments', () => {
    expect(result.links).toContain('http://fixture.local/notebooks');
    expect(result.links).toContain('http://fixture.local/news');
    expect(result.links.every((link) => !link.includes('#'))).toBe(true);
  });

  it('reports text length and a low link density for a prose page', () => {
    expect(result.textLength).toBeGreaterThan(1500);
    expect(result.linkDensity).toBeLessThan(0.2);
  });
});

describe('extractContent on the table and code fixture', () => {
  const result = extractContent(TABLE_HTML, `${BASE}/table`);

  it('keeps the table as a markdown table', () => {
    expect(result.markdown).toContain('| Name | Diameter (km) | Moons |');
    expect(result.markdown).toContain('| Mercury | 4879 | 0 |');
    expect(result.markdown).toContain('| Earth | 12742 | 1 |');
  });

  it('keeps the code in a fenced block', () => {
    expect(result.markdown).toContain('```');
    expect(result.markdown).toContain('const totalMoons');
  });
});

describe('extractContent on an empty page', () => {
  it('returns empty markdown and zero measurements', () => {
    const result = extractContent('<html><head></head><body></body></html>', BASE);
    expect(result.markdown).toBe('');
    expect(result.textLength).toBe(0);
    expect(result.linkDensity).toBe(0);
    expect(result.title).toBeNull();
  });
});
