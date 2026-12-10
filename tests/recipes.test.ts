import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RecipeStore, hostOfUrl, normaliseHost } from '../src/extract/recipes.js';

// The recipe store: persistence, replacement, heal counting and
// removal, against a temporary directory.

let dir: string;
let store: RecipeStore;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'pageglean-recipes-'));
  store = new RecipeStore(dir);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('recipe store', () => {
  it('saves and reads back a recipe, and a fresh store sees it too', async () => {
    const saved = await store.save('example.com', { price: 'span.price', title: 'h1' });
    expect(saved.host).toBe('example.com');
    expect(saved.healedCount).toBe(0);
    const reread = await new RecipeStore(dir).get('example.com');
    expect(reread?.fields).toEqual({ price: 'span.price', title: 'h1' });
  });

  it('keeps every recipe under concurrent saves', async () => {
    const hosts = Array.from({ length: 8 }, (_, i) => `host${i}.example.com`);
    await Promise.all(hosts.map((host) => store.save(host, { price: 'span.price' })));
    const listed = await store.list();
    for (const host of hosts) {
      expect(listed.some((recipe) => recipe.host === host)).toBe(true);
    }
    const reread = await new RecipeStore(dir).list();
    expect(reread.length).toBe(listed.length);
  });

  it('replacing a recipe keeps its counters and creation time', async () => {
    const first = await store.save('example.com', { price: 'span.price' });
    await store.recordHeal('example.com', 'price', 'span.cost');
    const replaced = await store.save('example.com', { price: 'div.price' });
    expect(replaced.createdAt).toBe(first.createdAt);
    expect(replaced.healedCount).toBe(1);
    expect(replaced.fields.price).toBe('div.price');
  });

  it('a heal without a new selector still counts', async () => {
    await store.save('example.com', { price: 'span.price' });
    await store.recordHeal('example.com', 'price', null);
    const recipe = await store.get('example.com');
    expect(recipe?.healedCount).toBe(1);
    expect(recipe?.fields.price).toBe('span.price');
  });

  it('removes a recipe and says when there was nothing to remove', async () => {
    await store.save('example.com', { price: 'span.price' });
    expect(await store.remove('example.com')).toBe(true);
    expect(await store.get('example.com')).toBeNull();
    expect(await store.remove('example.com')).toBe(false);
  });

  it('normalises hosts and refuses shapes that are not hosts', () => {
    expect(normaliseHost('Example.COM')).toBe('example.com');
    expect(normaliseHost('127.0.0.1:8080')).toBe('127.0.0.1:8080');
    expect(normaliseHost('not a host')).toBeNull();
    expect(normaliseHost('../escape')).toBeNull();
    expect(hostOfUrl('https://shop.example.com:8443/item')).toBe('shop.example.com:8443');
    expect(hostOfUrl('not a url')).toBeNull();
  });
});
