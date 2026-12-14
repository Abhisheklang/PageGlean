import type { Express, Request, Response } from 'express';
import type { AppConfig, LlmSettings } from '../config.js';
import { visionSettings } from '../parse/vision.js';
import { configuredProviders } from '../search/providers.js';
import { methodNotAllowed } from './shared.js';

// The configuration summary the playground's Settings view reads:
// which providers the operator configured on this server, under what
// names, and which models the language model endpoint says it
// serves. Names only. No endpoint address, no key material, nothing
// an operator would not print in a status page leaves this route;
// the provider keys stay on the server, where they belong.

interface ProviderSummary {
  configured: boolean;
  provider?: string;
  model?: string;
  models?: string[];
}

interface ModelsCacheEntry {
  at: number;
  models: string[];
}

// The models list is cached briefly: the Settings view may open
// often, and the endpoint's list does not change by the second. A
// failed listing is not cached, so a provider that comes up is
// picked up on the next open.
const MODELS_CACHE_MS = 60_000;
const modelsCache = new Map<string, ModelsCacheEntry>();

async function listModels(settings: LlmSettings): Promise<string[]> {
  const cacheKey = `${settings.baseUrl}|${settings.model}`;
  const cached = modelsCache.get(cacheKey);
  if (cached && Date.now() - cached.at < MODELS_CACHE_MS) return cached.models;
  let models: string[] | null = null;
  try {
    const response = await fetch(`${settings.baseUrl.replace(/\/+$/, '')}/models`, {
      headers: { authorization: `Bearer ${settings.apiKey}` },
      signal: AbortSignal.timeout(3000),
    });
    if (response.ok) {
      const body = (await response.json()) as { data?: Array<{ id?: unknown }> };
      const ids = (body.data ?? [])
        .map((entry) => entry?.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
      if (ids.length > 0) models = ids;
    }
  } catch {
    models = null;
  }
  if (models === null) return [settings.model];
  if (!models.includes(settings.model)) models = [settings.model, ...models];
  modelsCache.set(cacheKey, { at: Date.now(), models });
  return models;
}

async function summariseLlm(config: AppConfig): Promise<ProviderSummary> {
  if (!config.llm) return { configured: false };
  return {
    configured: true,
    provider: config.llmPreset ?? 'custom endpoint',
    model: config.llm.model,
    models: await listModels(config.llm),
  };
}

function summarisePlain(settings: LlmSettings | null): ProviderSummary {
  if (!settings) return { configured: false };
  return { configured: true, model: settings.model };
}

// Search, OCR and speech read parts of their settings from the
// environment at request time (operator keys, caller keys), so the
// summary reads the same environment the request paths read. Only
// provider names and model names leave; whether a caller key would
// be accepted is a fact about the shape of the setup, not a secret.
function summariseSearch(): { providers: string[]; defaultProvider: string } {
  const providers = configuredProviders();
  return {
    providers: [...providers, 'bing'],
    defaultProvider: providers[0] ?? 'bing',
  };
}

function summariseOcr(): {
  configured: boolean;
  model?: string;
  callerKeyAccepted: boolean;
} {
  const settings = visionSettings();
  const callerKeyAccepted = Boolean(
    process.env.PAGEGLEAN_OCR_BASE_URL?.trim() && process.env.PAGEGLEAN_OCR_MODEL?.trim(),
  );
  if (!settings) return { configured: false, callerKeyAccepted };
  return { configured: true, model: settings.model, callerKeyAccepted };
}

function summariseSpeech(config: AppConfig): {
  configured: boolean;
  model?: string;
  voice?: string;
  callerKeyAccepted: boolean;
  maxChars: number;
} {
  if (!config.speech) {
    return { configured: false, callerKeyAccepted: false, maxChars: config.speechMaxChars };
  }
  return {
    configured: true,
    model: config.speech.model,
    voice: config.speech.voice,
    callerKeyAccepted: true,
    maxChars: config.speechMaxChars,
  };
}

export function registerConfigRoutes(app: Express, deps: { config: AppConfig }): void {
  const { config } = deps;

  app.get('/api/config/summary', async (_request: Request, response: Response, next) => {
    try {
      response.json({
        requireKeys: config.requireKeys,
        adminConfigured: config.adminToken !== null,
        llm: await summariseLlm(config),
        embeddings: summarisePlain(config.embeddings),
        transcription: summarisePlain(config.transcription),
        speech: summariseSpeech(config),
        ocr: summariseOcr(),
        search: summariseSearch(),
        browser: {
          engine: config.browserEngine,
          cdpConfigured: config.browserCdpEndpoint !== null,
          profileEncryption: config.profileEncryptionKey
            ? 'operator-key'
            : 'generated-key-file',
          downloadMaxBytes: config.downloadMaxBytes,
        },
        crawl: {
          maxPages: config.crawlMaxPages,
          maxDiscovered: config.crawlMaxDiscovered,
        },
        jobs: {
          persist: config.jobsPersist,
          maxConcurrent: config.maxConcurrentJobs,
          maxStored: config.maxStoredJobs,
        },
      });
    } catch (error) {
      next(error);
    }
  });
  app.all('/api/config/summary', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'GET', 'Read it to see which providers this server has configured.'),
  );
}
