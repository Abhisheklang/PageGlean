import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserAction } from '../render/actions.js';

// Per-site extraction recipes: for one host, a CSS selector per schema
// field. A recipe is saved by a caller, or derived from a successful
// extraction whose inferred selectors the caller confirms. Extraction
// for a known host tries the recipe first; when a selector stops
// matching, the deterministic engine takes over for that field and the
// recipe is updated in place (see the extraction service), with the
// heal counted here.
//
// Recipes live in one JSON file in the data directory, next to the
// snapshot archive. Writes go through a temporary file and a rename, so
// a crash mid-write leaves the previous file intact.

export interface Recipe {
  host: string;
  fields: Record<string, string>;
  // Browser actions saved with the recipe, when the operator recorded
  // any: an extraction for this host runs them before the page is
  // read, so a value that only appears after a click or a typed input
  // can still be extracted. Absent when the recipe carries none.
  actions?: BrowserAction[];
  createdAt: string;
  updatedAt: string;
  healedCount: number;
  uses: number;
}

interface RecipeFile {
  recipes: Recipe[];
}

const HOST_PATTERN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/;

export function normaliseHost(raw: string): string | null {
  const host = raw.trim().toLowerCase();
  if (host.length === 0 || host.length > 253) return null;
  if (!HOST_PATTERN.test(host)) return null;
  return host;
}

export function hostOfUrl(rawUrl: string): string | null {
  try {
    return normaliseHost(new URL(rawUrl).host);
  } catch {
    return null;
  }
}

export class RecipeStore {
  private cache: Recipe[] | null = null;
  private readonly file: string;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.file = path.resolve(dataDir, 'recipes.json');
  }

  get filePath(): string {
    return this.file;
  }

  // Serialises mutations. Every save, heal, use and removal reads the
  // shared cache, changes it and writes the whole file back; run two
  // of them at once and they interleave, so one write can carry a
  // stale copy over the other and both can rename the same temporary
  // file. The chain runs them one at a time, the way the monitor
  // store already serialises its file.
  private serialise<T>(body: () => Promise<T>): Promise<T> {
    let result: T;
    const run = async (): Promise<void> => {
      result = await body();
    };
    this.writeChain = this.writeChain.then(run, run);
    return this.writeChain.then(() => result);
  }

  private async load(): Promise<Recipe[]> {
    if (this.cache) return this.cache;
    try {
      const raw = await readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw) as RecipeFile;
      this.cache = Array.isArray(parsed.recipes) ? parsed.recipes : [];
    } catch {
      // No file yet, or a damaged one: start empty rather than fail.
      // The store is operator-managed data, like the snapshot archive.
      this.cache = [];
    }
    return this.cache;
  }

  private async persist(): Promise<void> {
    const recipes = this.cache ?? [];
    await mkdir(path.dirname(this.file), { recursive: true });
    // A temporary name unique to this process and moment: two stores
    // pointed at the same directory must never rename one shared
    // temporary file out from under each other.
    const temp = `${this.file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await writeFile(temp, JSON.stringify({ recipes }, null, 2), 'utf8');
    await rename(temp, this.file);
  }

  async list(): Promise<Recipe[]> {
    const recipes = await this.load();
    return [...recipes].sort((a, b) => (a.host < b.host ? -1 : 1));
  }

  async get(host: string): Promise<Recipe | null> {
    const recipes = await this.load();
    return recipes.find((recipe) => recipe.host === host) ?? null;
  }

  // Creates or replaces the recipe for a host. Replacing keeps the
  // original creation time and the heal and use counters: it is the
  // same recipe with new selectors, not a new recipe. The actions are
  // replaced only when the caller sends them (an empty list clears
  // them); a save that says nothing about actions leaves the saved
  // ones in place, so updating selectors never silently drops the
  // steps that make the page readable.
  async save(
    host: string,
    fields: Record<string, string>,
    actions?: BrowserAction[],
  ): Promise<Recipe> {
    return this.serialise(async () => {
      const recipes = await this.load();
      const now = new Date().toISOString();
      const existing = recipes.find((recipe) => recipe.host === host);
      if (existing) {
        existing.fields = { ...fields };
        if (actions !== undefined) {
          if (actions.length > 0) existing.actions = [...actions];
          else delete existing.actions;
        }
        existing.updatedAt = now;
        await this.persist();
        return existing;
      }
      const recipe: Recipe = {
        host,
        fields: { ...fields },
        ...(actions && actions.length > 0 ? { actions: [...actions] } : {}),
        createdAt: now,
        updatedAt: now,
        healedCount: 0,
        uses: 0,
      };
      recipes.push(recipe);
      await this.persist();
      return recipe;
    });
  }

  async recordUse(host: string): Promise<void> {
    await this.serialise(async () => {
      const recipes = await this.load();
      const recipe = recipes.find((entry) => entry.host === host);
      if (!recipe) return;
      recipe.uses += 1;
      await this.persist();
    });
  }

  // Updates one field's selector after a heal and counts the heal.
  async recordHeal(host: string, field: string, selector: string | null): Promise<void> {
    await this.serialise(async () => {
      const recipes = await this.load();
      const recipe = recipes.find((entry) => entry.host === host);
      if (!recipe) return;
      if (selector) recipe.fields[field] = selector;
      recipe.healedCount += 1;
      recipe.updatedAt = new Date().toISOString();
      await this.persist();
    });
  }

  async remove(host: string): Promise<boolean> {
    return this.serialise(async () => {
      const recipes = await this.load();
      const index = recipes.findIndex((recipe) => recipe.host === host);
      if (index < 0) return false;
      recipes.splice(index, 1);
      await this.persist();
      return true;
    });
  }
}
