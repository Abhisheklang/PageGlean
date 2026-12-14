import type { AppConfig } from '../config.js';

// The one provider layer behind the language model features (schema
// inference refinement, plain-language schema building, ask-a-crawl
// synthesis). It speaks to an OpenAI-compatible chat endpoint the
// operator configured by environment: base URL, key and model. The
// key is a secret. It is sent only to that endpoint, as a Bearer
// token, and it never appears in a response, a warning or a log line.
//
// Configuring a provider changes where data goes: the prompts built
// by the features above this layer contain text taken from scraped
// pages, and those prompts leave this machine for the operator's
// endpoint. The default scrape path sends nothing anywhere; a feature
// only calls this layer when the operator configured a provider and
// the caller asked for the feature. Page content inside a prompt is
// untrusted data, and the features that use this layer say so in
// their system messages.
//
// When no provider is configured, this layer is never reached: each
// feature either uses its deterministic route or answers with the
// plain configuration message below. Nothing is fabricated here, and
// a caller can always tell which route produced a result, because the
// features record it in their responses.

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ChatResult {
  content: string;
  model: string;
  // The token counts the endpoint reported for the call, when it
  // reported any. Endpoints that omit usage leave this unset rather
  // than PageGlean estimating counts it cannot know.
  usage?: ChatUsage;
}

export class LlmError extends Error {}

export const LLM_NOT_CONFIGURED_MESSAGE =
  'No language model provider is configured on this server. Set PAGEGLEAN_LLM_BASE_URL, PAGEGLEAN_LLM_API_KEY and PAGEGLEAN_LLM_MODEL to use the provider route.';

// The answer when a request names a model but the server has no
// provider configured to serve it: the override is refused plainly
// rather than silently ignored, so the caller never believes a model
// ran when none did.
export const MODEL_NOT_CONFIGURED_MESSAGE =
  'This request named a model, but no language model provider is configured on this server, so no model can serve it. Configure a provider on the server (PAGEGLEAN_LLM_BASE_URL, PAGEGLEAN_LLM_API_KEY and PAGEGLEAN_LLM_MODEL, or PAGEGLEAN_LLM_PROVIDER=ollama), or send the request without naming a model.';

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export function llmConfigured(config: AppConfig): boolean {
  return config.llm !== null;
}

type FetchFn = (url: string, init: Record<string, unknown>) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}>;

// Sends one chat completion request and returns the answer text, the
// model name and the endpoint's own token counts. Throws LlmError
// with a plain message on any failure; callers either surface that
// message or fall back to their deterministic route and say so.
//
// A caller may name a model override: a model the endpoint serves
// instead of the configured default. The override is only a name; it
// goes to the operator's own configured endpoint with the server's
// own key, and the result records the model that actually served the
// request, so a response never credits the wrong model.
export async function chatComplete(
  config: AppConfig,
  messages: ChatMessage[],
  fetchFn: FetchFn = fetch as unknown as FetchFn,
  modelOverride?: string,
  // A caller-supplied key for this one request. It replaces the
  // operator's key on the operator's own endpoint; the endpoint is
  // never the caller's choice, so a caller key cannot aim the server
  // at an internal address.
  callerApiKey?: string,
): Promise<ChatResult> {
  const settings = config.llm;
  if (!settings) {
    throw new LlmError(LLM_NOT_CONFIGURED_MESSAGE);
  }
  const model = modelOverride ?? settings.model;
  const endpoint = `${settings.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  let responseText: string;
  let status: number;
  try {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${callerApiKey ?? settings.apiKey}`,
      },
      body: JSON.stringify({ model, messages, temperature: 0 }),
      signal: AbortSignal.timeout(config.webhookTimeoutMs * 4),
    });
    status = response.status;
    responseText = await response.text();
  } catch {
    // The platform error text is not copied into the message: it can
    // carry internal addresses and library wording a caller cannot
    // act on. The plain sentence names what to check instead.
    throw new LlmError(
      'The language model provider could not be reached. Check that the provider endpoint is running and that PAGEGLEAN_LLM_BASE_URL is right.',
    );
  }
  if (responseText.length > MAX_RESPONSE_BYTES) {
    throw new LlmError('The language model provider answered with more data than PageGlean will read.');
  }
  if (status < 200 || status >= 300) {
    throw new LlmError(
      `The language model provider answered with status ${status}. Check PAGEGLEAN_LLM_BASE_URL, PAGEGLEAN_LLM_API_KEY and PAGEGLEAN_LLM_MODEL.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseText);
  } catch {
    throw new LlmError('The language model provider did not answer with JSON.');
  }
  const root = parsed as {
    choices?: Array<{ message?: { content?: unknown } }>;
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
  };
  const content = root.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || content.trim() === '') {
    throw new LlmError('The language model provider returned no answer text.');
  }
  const usageRaw = root.usage;
  const usage: ChatUsage | undefined =
    usageRaw &&
    typeof usageRaw.prompt_tokens === 'number' &&
    typeof usageRaw.completion_tokens === 'number' &&
    typeof usageRaw.total_tokens === 'number'
      ? {
          promptTokens: usageRaw.prompt_tokens,
          completionTokens: usageRaw.completion_tokens,
          totalTokens: usageRaw.total_tokens,
        }
      : undefined;
  return { content, model, ...(usage ? { usage } : {}) };
}

// Pulls the first JSON object out of a provider answer. Providers wrap
// JSON in prose or code fences often enough that the features accept
// an object found anywhere in the text; anything else is refused, so
// a rambling answer can never be mistaken for a schema.
export function jsonObjectFromText(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}
