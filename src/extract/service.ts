import * as cheerio from 'cheerio';
import type { AppConfig } from '../config.js';
import {
  EMBEDDINGS_NOT_CONFIGURED_MESSAGE,
  EmbeddingsError,
  embeddingsConfigured,
  embeddingsForText,
  type EmbeddingsBlock,
} from '../embeddings/client.js';
import { ScrapeError } from '../guard/errors.js';
import { renderWithBrowser } from '../render/browserEngine.js';
import type { CitationSource, ScrapeService } from '../scrape/service.js';
import type { SnapshotStore } from '../snapshots/store.js';
import {
  coerceForSpec,
  extractFromHtml,
  selectText,
  type ExtractionOutcome,
  type FieldSource,
} from './extract.js';
import { hostOfUrl, RecipeStore } from './recipes.js';
import { leafPaths, specAtPath, type ExtractionSchema } from './schema.js';

// The extraction service: runs the deterministic engine over a freshly
// scraped page or over a stored snapshot, applies the host's recipe
// first when one exists, heals broken recipe selectors from the
// engine's own finds, and optionally verifies the extracted values
// against the rendered page.

export interface ExtractOptions {
  // The API key this extraction is running for, recorded on any
  // snapshot the extraction's scrape stores.
  ownerKeyId?: string | null;
  verifyVisually?: boolean;
  format?: 'citations';
  // Also embed the source page's markdown with the configured
  // embeddings endpoint. Unconfigured, the result carries a warning
  // instead of vectors.
  includeEmbeddings?: boolean;
  // Set when the schema was built from plain-language field
  // descriptions rather than sent as a schema: which route built it.
  // Absent when the caller sent a schema of their own.
  schemaSource?: 'deterministic' | 'provider';
  // The provider's token counts for building that schema, when the
  // provider built it and reported them.
  providerUsage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  // The model that built the schema, when the provider route built
  // it: the caller's override when one was given, otherwise the
  // configured model.
  modelUsed?: string;
}

export interface ExtractResult {
  url: string;
  finalUrl?: string;
  snapshotId?: string;
  engine?: string;
  data: Record<string, unknown>;
  fieldSources: Record<string, FieldSource>;
  missing: string[];
  qualityScore: number | null;
  recipeUsed: boolean;
  recipeHealed: string[];
  verified?: Record<string, boolean>;
  sources?: CitationSource[];
  citations?: Record<string, number[]>;
  // Set when embeddings were asked for and the configured endpoint
  // returned them: the model name and one vector per markdown chunk.
  embeddings?: EmbeddingsBlock;
  // Set when the schema was built from plain-language descriptions:
  // which route built it, and the provider's token counts when the
  // provider built it and reported them.
  schemaSource?: 'deterministic' | 'provider';
  providerUsage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  modelUsed?: string;
  warnings: string[];
}

export interface CompareColumn {
  url: string;
  qualityScore: number | null;
  engine?: string;
  snapshotId?: string;
  error?: string;
}

export interface CompareResult {
  sources: CompareColumn[];
  rows: Array<{
    field: string;
    values: unknown[];
    fieldSources: Array<FieldSource | null>;
  }>;
  warnings: string[];
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let current = target;
  for (const part of parts.slice(0, -1)) {
    const next = current[part];
    if (typeof next !== 'object' || next === null || Array.isArray(next)) {
      current[part] = {};
    }
    current = current[part] as Record<string, unknown>;
  }
  current[parts[parts.length - 1] as string] = value;
}

function getPath(target: Record<string, unknown>, path: string): unknown {
  let current: unknown = target;
  for (const part of path.split('.')) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export class ExtractService {
  constructor(
    private readonly config: AppConfig,
    private readonly scrapeService: ScrapeService,
    private readonly snapshots: SnapshotStore | null,
    private readonly recipes: RecipeStore,
  ) {}

  // Runs the engine over one page of HTML, then applies the host's
  // recipe: recipe selectors that still match win over the engine's
  // finds, and a selector that stopped matching is healed from the
  // engine's find for that field when the engine found one.
  private async applyRecipe(
    html: string,
    pageUrl: string,
    schema: ExtractionSchema,
    outcome: ExtractionOutcome,
  ): Promise<{ recipeUsed: boolean; recipeHealed: string[] }> {
    const host = hostOfUrl(pageUrl);
    if (!host) return { recipeUsed: false, recipeHealed: [] };
    const recipe = await this.recipes.get(host);
    if (!recipe) return { recipeUsed: false, recipeHealed: [] };

    let recipeUsed = false;
    const healed: string[] = [];
    for (const path of leafPaths(schema.fields)) {
      const selector = recipe.fields[path];
      if (!selector) continue;
      const spec = specAtPath(schema, path);
      if (!spec) continue;
      const texts = selectText(html, selector);
      const value = texts ? coerceForSpec(texts, spec) : undefined;
      if (value !== undefined) {
        setPath(outcome.data, path, value);
        outcome.fieldSources[path] = 'recipe';
        outcome.missing = outcome.missing.filter((entry) => entry !== path);
        recipeUsed = true;
        continue;
      }
      // The selector no longer produces a value for this field. When
      // the deterministic engine found the field anyway, the recipe is
      // healed: the engine's inferred selector replaces the broken one
      // (when it inferred one) and the heal is counted.
      if (outcome.fieldSources[path] !== undefined) {
        healed.push(path);
        await this.recipes.recordHeal(host, path, outcome.selectors[path] ?? null);
      }
    }
    if (recipeUsed) await this.recipes.recordUse(host);
    return { recipeUsed, recipeHealed: healed };
  }

  private async verifyVisually(
    pageUrl: string,
    data: Record<string, unknown>,
    schema: ExtractionSchema,
  ): Promise<Record<string, boolean>> {
    const rendered = await renderWithBrowser(pageUrl, this.config, { visibleText: true });
    const visible =
      rendered.visibleText ?? collapse(cheerio.load(rendered.html)('body').text());
    const haystack = collapse(visible).toLowerCase();
    const verified: Record<string, boolean> = {};
    for (const path of leafPaths(schema.fields)) {
      const value = getPath(data, path);
      if (typeof value !== 'string' && typeof value !== 'number') continue;
      const needle = collapse(String(value)).toLowerCase();
      verified[path] = needle.length > 0 && haystack.includes(needle);
    }
    return verified;
  }

  private async finish(
    base: Omit<ExtractResult, 'verified' | 'sources' | 'citations' | 'embeddings'> & {
      title: string | null;
      fetchedAt: string;
    },
    schema: ExtractionSchema,
    options: ExtractOptions,
    verifyUrl: string,
    sourceMarkdown?: string,
  ): Promise<ExtractResult> {
    const { title, fetchedAt, ...rest } = base;
    const result: ExtractResult = { ...rest };
    if (options.schemaSource) {
      result.schemaSource = options.schemaSource;
      if (options.providerUsage) result.providerUsage = options.providerUsage;
      if (options.modelUsed) result.modelUsed = options.modelUsed;
    }
    if (options.includeEmbeddings) {
      // Same rule as scrape: vectors from the configured endpoint or
      // a plain warning, never invented numbers.
      if (!embeddingsConfigured(this.config)) {
        result.warnings.push(EMBEDDINGS_NOT_CONFIGURED_MESSAGE);
      } else if (sourceMarkdown === undefined) {
        result.warnings.push('Embeddings were asked for, but this extraction has no page text to embed.');
      } else {
        try {
          result.embeddings = await embeddingsForText(this.config, sourceMarkdown);
        } catch (error) {
          result.warnings.push(
            error instanceof EmbeddingsError
              ? error.message
              : 'Embeddings were asked for, but the embeddings call failed.',
          );
        }
      }
    }
    if (options.verifyVisually) {
      try {
        result.verified = await this.verifyVisually(verifyUrl, result.data, schema);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        result.warnings.push(
          `Visual verification could not run, so no verified flags are included. Renderer said: ${detail}`,
        );
      }
    }
    if (options.format === 'citations') {
      result.sources = [
        {
          index: 1,
          url: result.finalUrl ?? result.url,
          title,
          fetchedAt,
          ...(result.snapshotId ? { snapshotId: result.snapshotId } : {}),
        },
      ];
      const citations: Record<string, number[]> = {};
      for (const path of leafPaths(schema.fields)) {
        if (result.fieldSources[path] !== undefined) citations[path] = [1];
      }
      result.citations = citations;
    }
    return result;
  }

  async extractFromUrl(
    url: string,
    schema: ExtractionSchema,
    options: ExtractOptions = {},
  ): Promise<ExtractResult> {
    // A recipe can carry browser actions: the steps that make this
    // site's pages readable (a click that reveals a value, a typed
    // search). They run as part of the scrape the extraction reads,
    // and the result's warnings say they ran.
    const host = hostOfUrl(url);
    const savedRecipe = host ? await this.recipes.get(host) : null;
    const recipeActions =
      savedRecipe?.actions && savedRecipe.actions.length > 0 ? savedRecipe.actions : undefined;
    const internal = await this.scrapeService.scrapeInternal(url, {
      ...(recipeActions ? { actions: recipeActions } : {}),
      ownerKeyId: options.ownerKeyId ?? null,
    });
    const outcome = extractFromHtml(internal.html, schema);
    const { recipeUsed, recipeHealed } = await this.applyRecipe(
      internal.html,
      internal.result.finalUrl,
      schema,
      outcome,
    );
    return this.finish(
      {
        url,
        finalUrl: internal.result.finalUrl,
        ...(internal.result.snapshotId ? { snapshotId: internal.result.snapshotId } : {}),
        engine: internal.result.engine,
        data: outcome.data,
        fieldSources: outcome.fieldSources,
        missing: outcome.missing,
        qualityScore: internal.result.quality.score,
        recipeUsed,
        recipeHealed,
        warnings: [
          ...internal.result.warnings,
          ...(recipeActions
            ? [
                `The recipe saved for this site carries ${recipeActions.length} browser action${recipeActions.length === 1 ? '' : 's'}, which ran before the page was read.`,
              ]
            : []),
        ],
        title: internal.result.title,
        fetchedAt: new Date().toISOString(),
      },
      schema,
      options,
      internal.result.finalUrl,
      internal.result.markdown,
    );
  }

  // Extraction over a stored snapshot. Nothing is fetched: the stored
  // HTML is the whole input, which the tests prove by running this
  // after the fixture server has been shut down. (Visual verification
  // is the one exception: it renders the snapshot's URL live, and says
  // so in the README.)
  async extractFromSnapshot(
    snapshotId: string,
    schema: ExtractionSchema,
    options: ExtractOptions = {},
  ): Promise<ExtractResult> {
    if (!this.snapshots) {
      throw new ScrapeError(
        'SNAPSHOTS_DISABLED',
        'The snapshot archive is turned off on this server (PAGEGLEAN_SNAPSHOTS=0), so there is no snapshot to extract from.',
        404,
      );
    }
    const stored = await this.snapshots.get(snapshotId);
    if (!stored) {
      throw new ScrapeError(
        'SNAPSHOT_NOT_FOUND',
        'No snapshot with that ID is stored. List the stored snapshots with GET /api/snapshots.',
        404,
      );
    }
    const outcome = extractFromHtml(stored.html, schema);
    const { recipeUsed, recipeHealed } = await this.applyRecipe(
      stored.html,
      stored.meta.url,
      schema,
      outcome,
    );
    return this.finish(
      {
        url: stored.meta.url,
        snapshotId: stored.meta.id,
        engine: stored.meta.engine,
        data: outcome.data,
        fieldSources: outcome.fieldSources,
        missing: outcome.missing,
        qualityScore: stored.meta.qualityScore,
        recipeUsed,
        recipeHealed,
        warnings: [],
        title: null,
        fetchedAt: stored.meta.fetchedAt,
      },
      schema,
      options,
      stored.meta.url,
      stored.markdown,
    );
  }

  // One schema across several pages. A page that cannot be read becomes
  // a column of nulls with the reason on its source entry, never a
  // failed request: the comparison is the answer, and a missing column
  // is part of it.
  async compare(
    urls: string[],
    schema: ExtractionSchema,
    options: ExtractOptions = {},
  ): Promise<CompareResult> {
    const columns: CompareColumn[] = [];
    const perSource: Array<{ data: Record<string, unknown>; fieldSources: Record<string, FieldSource> } | null> = [];
    const warnings: string[] = [];
    for (const url of urls) {
      try {
        const result = await this.extractFromUrl(url, schema, options);
        columns.push({
          url,
          qualityScore: result.qualityScore,
          ...(result.engine ? { engine: result.engine } : {}),
          ...(result.snapshotId ? { snapshotId: result.snapshotId } : {}),
        });
        perSource.push({ data: result.data, fieldSources: result.fieldSources });
        warnings.push(...result.warnings.map((warning) => `${url}: ${warning}`));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        columns.push({ url, qualityScore: null, error: detail });
        perSource.push(null);
      }
    }
    const rows = leafPaths(schema.fields).map((path) => ({
      field: path,
      values: perSource.map((source) => {
        if (!source) return null;
        const value = getPath(source.data, path);
        return value === undefined ? null : value;
      }),
      fieldSources: perSource.map((source) => source?.fieldSources[path] ?? null),
    }));
    return { sources: columns, rows, warnings };
  }
}
