import type { AppConfig } from '../config.js';

// Embeddings output: when a scrape or an extract asks for
// includeEmbeddings, the text is sent to an OpenAI-compatible
// embeddings endpoint the operator configured (base URL, optional
// key, model) and the vectors come back in the response, unchanged,
// with the model name recorded. The endpoint is the operator's own
// configuration, so it is called directly; it is never derived from
// the page being scraped.
//
// When no endpoint is configured, nothing is invented: the response
// carries no embeddings and the warnings say why, in plain words.

export interface EmbeddingsBlock {
  model: string;
  chunks: Array<{ index: number; vector: number[] }>;
}

export class EmbeddingsError extends Error {}

export const EMBEDDINGS_NOT_CONFIGURED_MESSAGE =
  'Embeddings were asked for, but no embeddings endpoint is configured on this server. Set PAGEGLEAN_EMBEDDINGS_BASE_URL and PAGEGLEAN_EMBEDDINGS_MODEL (and PAGEGLEAN_EMBEDDINGS_API_KEY if the endpoint needs one), or drop includeEmbeddings.';

// One input per call stays well inside the input limits of the
// common endpoints; longer texts are cut at paragraph or line
// boundaries where one is near.
const MAX_CHUNK_CHARS = 8000;
const MAX_CHUNKS = 32;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export function embeddingsConfigured(config: AppConfig): boolean {
  return config.embeddings !== null;
}

export function chunkText(text: string): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > 0 && chunks.length < MAX_CHUNKS) {
    if (rest.length <= MAX_CHUNK_CHARS) {
      chunks.push(rest);
      break;
    }
    const window = rest.slice(0, MAX_CHUNK_CHARS);
    const boundary = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('\n'));
    const cut = boundary > MAX_CHUNK_CHARS / 2 ? boundary : MAX_CHUNK_CHARS;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  return chunks.filter((chunk) => chunk.length > 0);
}

type FetchFn = (url: string, init: Record<string, unknown>) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}>;

// Sends the texts to the configured endpoint and returns the vectors
// exactly as the endpoint returned them, ordered by the endpoint's
// own index field. Throws EmbeddingsError with a plain message on
// any failure; callers put that message in the response warnings.
export async function embeddingsForText(
  config: AppConfig,
  text: string,
  fetchFn: FetchFn = fetch as unknown as FetchFn,
): Promise<EmbeddingsBlock> {
  const settings = config.embeddings;
  if (!settings) {
    throw new EmbeddingsError(EMBEDDINGS_NOT_CONFIGURED_MESSAGE);
  }
  const chunks = chunkText(text);
  if (chunks.length === 0) {
    throw new EmbeddingsError('Embeddings were asked for, but the page produced no text to embed.');
  }
  const endpoint = `${settings.baseUrl.replace(/\/+$/, '')}/embeddings`;
  let responseText: string;
  let status: number;
  try {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(settings.apiKey ? { authorization: `Bearer ${settings.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: settings.model, input: chunks }),
      signal: AbortSignal.timeout(config.webhookTimeoutMs * 4),
    });
    status = response.status;
    responseText = await response.text();
  } catch {
    throw new EmbeddingsError(
      'Embeddings were asked for, but the embeddings endpoint could not be reached. Check that the endpoint is running and that PAGEGLEAN_EMBEDDINGS_BASE_URL is right.',
    );
  }
  if (responseText.length > MAX_RESPONSE_BYTES) {
    throw new EmbeddingsError('Embeddings were asked for, but the embeddings endpoint answered with more data than PageGlean will read.');
  }
  if (status < 200 || status >= 300) {
    throw new EmbeddingsError(
      `Embeddings were asked for, but the embeddings endpoint answered with status ${status}. Check PAGEGLEAN_EMBEDDINGS_BASE_URL, PAGEGLEAN_EMBEDDINGS_MODEL and the key.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseText);
  } catch {
    throw new EmbeddingsError('Embeddings were asked for, but the embeddings endpoint did not answer with JSON.');
  }
  const data = (parsed as { data?: unknown }).data;
  if (!Array.isArray(data) || data.length === 0) {
    throw new EmbeddingsError('Embeddings were asked for, but the embeddings endpoint returned no vectors.');
  }
  const vectors: Array<{ index: number; vector: number[] }> = [];
  for (const entry of data as Array<{ index?: unknown; embedding?: unknown }>) {
    const index = typeof entry?.index === 'number' ? entry.index : vectors.length;
    const embedding = entry?.embedding;
    if (
      !Array.isArray(embedding) ||
      embedding.length === 0 ||
      !embedding.every((value) => typeof value === 'number' && Number.isFinite(value))
    ) {
      throw new EmbeddingsError('Embeddings were asked for, but the embeddings endpoint returned a vector that is not a list of numbers.');
    }
    vectors.push({ index, vector: embedding as number[] });
  }
  vectors.sort((a, b) => a.index - b.index);
  return { model: settings.model, chunks: vectors };
}
