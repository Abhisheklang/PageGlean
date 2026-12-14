import { ScrapeError } from '../guard/errors.js';

// Image OCR and captioning, and OCR for scanned PDFs, run through a
// provider the operator configured or a key the caller supplied for
// this one request. PageGlean ships no OCR engine of its own and
// invents no text: with nothing configured, an image upload answers
// with the plain configuration message below.
//
// The provider shape is the OpenAI-compatible chat endpoint the rest
// of PageGlean already speaks, with the file sent as a data URI in an
// image_url part. The operator sets the endpoint and model:
//
//   PAGEGLEAN_OCR_BASE_URL   for example https://api.openai.com/v1
//   PAGEGLEAN_OCR_API_KEY    the operator's key (optional when the
//                            caller sends their own per request)
//   PAGEGLEAN_OCR_MODEL      a vision-capable model on that endpoint
//
// A caller may send their own key (and model) per request; the key
// goes only to the operator's configured endpoint, never to an
// address the caller picks, so a caller key cannot be used to make
// the server call internal addresses. A scanned PDF is sent whole to
// the same hook: providers that accept PDF input read it, and a
// provider that refuses it produces a warning saying so, not a guess.

export type VisionMode = 'ocr' | 'caption';

export interface VisionSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
}

// What a caller may supply for one request. Both fields are optional
// overrides on the operator's settings.
export interface CallerVision {
  apiKey?: string;
  model?: string;
}

// The hook itself, injectable so tests (and an operator embedding
// PageGlean) can supply their own OCR route. It receives the file
// bytes and answers with the text it read.
export type VisionHook = (
  data: Buffer,
  mimeType: string,
  mode: VisionMode,
) => Promise<{ text: string; model: string }>;

export const VISION_NOT_CONFIGURED_MESSAGE =
  'Image reading is not configured on this server, so the image was not read. The operator can set PAGEGLEAN_OCR_BASE_URL, PAGEGLEAN_OCR_API_KEY and PAGEGLEAN_OCR_MODEL to an OpenAI-compatible vision endpoint, or the caller can send their own key in the x-ocr-api-key header when the operator has set the endpoint and model.';

type FetchFn = (url: string, init: Record<string, unknown>) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}>;

const MAX_RESPONSE_CHARS = 8 * 1024 * 1024;

// Resolves the settings for one request from the environment and the
// caller's overrides, or null when no complete route exists. A caller
// key with no operator endpoint is not a route: the endpoint is the
// operator's choice, as the header comment explains.
export function visionSettings(
  caller: CallerVision = {},
  env: NodeJS.ProcessEnv = process.env,
): VisionSettings | null {
  const baseUrl = env.PAGEGLEAN_OCR_BASE_URL?.trim();
  const model = caller.model?.trim() || env.PAGEGLEAN_OCR_MODEL?.trim();
  const apiKey = caller.apiKey?.trim() || env.PAGEGLEAN_OCR_API_KEY?.trim();
  if (!baseUrl || !model || !apiKey) return null;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey, model };
}

export function visionConfigured(caller: CallerVision = {}, env: NodeJS.ProcessEnv = process.env): boolean {
  return visionSettings(caller, env) !== null;
}

const PROMPTS: Record<VisionMode, string> = {
  ocr: 'Read all of the text in this file exactly as written, preserving line breaks and table layout as markdown where the layout is a table. Answer with the text only. If there is no text, answer with an empty response.',
  caption:
    'Describe this image in plain words for someone who cannot see it: what it shows, any text visible in it quoted exactly, and any numbers or labels. Answer with the description only.',
};

// Builds the default hook from resolved settings. Throws a
// ScrapeError with a plain message on any provider failure; the key
// never appears in a message, a log line or a response.
export function visionHookFromSettings(
  settings: VisionSettings,
  fetchFn: FetchFn = fetch as unknown as FetchFn,
  timeoutMs = 120_000,
): VisionHook {
  return async (data, mimeType, mode) => {
    const endpoint = `${settings.baseUrl}/chat/completions`;
    let status: number;
    let responseText: string;
    try {
      const response = await fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${settings.apiKey}`,
        },
        body: JSON.stringify({
          model: settings.model,
          temperature: 0,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: PROMPTS[mode] },
                {
                  type: 'image_url',
                  image_url: { url: `data:${mimeType};base64,${data.toString('base64')}` },
                },
              ],
            },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
      responseText = await response.text();
    } catch {
      throw new ScrapeError(
        'OCR_FAILED',
        'The image reading provider could not be reached. Check that PAGEGLEAN_OCR_BASE_URL is right and the provider is running.',
        502,
      );
    }
    if (responseText.length > MAX_RESPONSE_CHARS) {
      throw new ScrapeError('OCR_FAILED', 'The image reading provider answered with more data than PageGlean will read.', 502);
    }
    if (status < 200 || status >= 300) {
      throw new ScrapeError(
        'OCR_FAILED',
        `The image reading provider answered with status ${status}. Check PAGEGLEAN_OCR_BASE_URL, the API key and PAGEGLEAN_OCR_MODEL. A scanned PDF also needs a provider that accepts PDF input.`,
        502,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(responseText);
    } catch {
      throw new ScrapeError('OCR_FAILED', 'The image reading provider did not answer with JSON.', 502);
    }
    const content = (parsed as { choices?: Array<{ message?: { content?: unknown } }> })
      .choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
      throw new ScrapeError('OCR_FAILED', 'The image reading provider returned no text.', 502);
    }
    return { text: content.trim(), model: settings.model };
  };
}

// The hook for one request, or null when nothing is configured.
export function visionHookFor(
  caller: CallerVision = {},
  env: NodeJS.ProcessEnv = process.env,
  fetchFn?: FetchFn,
): VisionHook | null {
  const settings = visionSettings(caller, env);
  if (!settings) return null;
  return visionHookFromSettings(settings, fetchFn);
}
