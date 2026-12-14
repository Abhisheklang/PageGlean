import type { AppConfig } from '../config.js';
import { ScrapeError } from '../guard/errors.js';

// Speech output: text becomes audio through an OpenAI-compatible
// speech endpoint the operator configured (PAGEGLEAN_SPEECH_BASE_URL
// and PAGEGLEAN_SPEECH_MODEL, with PAGEGLEAN_SPEECH_API_KEY and
// PAGEGLEAN_SPEECH_VOICE optional). PageGlean ships no voice of its
// own and synthesises nothing locally: with no endpoint configured
// the feature answers 501 and says what to set.
//
// A caller may send their own key (and name a model or voice) for one
// request. The key goes only to the operator's configured endpoint,
// never to an address the caller picks, so a caller key cannot aim
// the server at internal addresses. The text leaves this machine for
// that endpoint; that is the operator's choice, made by configuring
// the provider, and the same warning shape as transcription applies.

export type SpeechFormat = 'mp3' | 'opus' | 'aac' | 'flac' | 'wav' | 'pcm';

export const SPEECH_FORMATS: SpeechFormat[] = ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'];

export const SPEECH_CONTENT_TYPES: Record<SpeechFormat, string> = {
  mp3: 'audio/mpeg',
  opus: 'audio/opus',
  aac: 'audio/aac',
  flac: 'audio/flac',
  wav: 'audio/wav',
  pcm: 'audio/pcm',
};

export const SPEECH_NOT_CONFIGURED_MESSAGE =
  'Speech output is not configured on this server, so no audio was made. The operator can set PAGEGLEAN_SPEECH_BASE_URL and PAGEGLEAN_SPEECH_MODEL to an OpenAI-compatible speech endpoint (PAGEGLEAN_SPEECH_API_KEY and PAGEGLEAN_SPEECH_VOICE are optional), or the caller can send their own key with the request once the operator has set the endpoint and model. PageGlean ships no voice of its own.';

export interface SpeechRequest {
  text: string;
  voice?: string;
  format?: SpeechFormat;
  speed?: number;
  // A model name on the operator's endpoint, instead of the
  // configured default. Only a name; it cannot move the request.
  model?: string;
  // A caller-supplied key for this one request, sent only to the
  // operator's endpoint.
  apiKey?: string;
}

export interface SpeechResult {
  audio: Buffer;
  format: SpeechFormat;
  contentType: string;
  model: string;
  voice: string;
}

export function speechConfigured(config: AppConfig): boolean {
  return config.speech !== null;
}

type FetchFn = (url: string, init: Record<string, unknown>) => Promise<{
  ok: boolean;
  status: number;
  headers: { get: (name: string) => string | null };
  arrayBuffer: () => Promise<ArrayBuffer>;
}>;

// Sends the text to the configured endpoint's /audio/speech route and
// returns the audio bytes. Throws ScrapeError with a plain message on
// any failure; the key never appears in a message. The answer is read
// under the configured byte cap: a larger answer is refused whole,
// never truncated into a corrupt audio file.
export async function synthesizeSpeech(
  config: AppConfig,
  request: SpeechRequest,
  fetchFn: FetchFn = fetch as unknown as FetchFn,
): Promise<SpeechResult> {
  const settings = config.speech;
  if (!settings) {
    throw new ScrapeError('SPEECH_NOT_CONFIGURED', SPEECH_NOT_CONFIGURED_MESSAGE, 501);
  }
  const text = request.text.trim();
  if (text === '') {
    throw new ScrapeError('INVALID_REQUEST', 'The text field is empty. Send the words to speak.');
  }
  if (text.length > config.speechMaxChars) {
    throw new ScrapeError(
      'PAYLOAD_TOO_LARGE',
      `The text is ${text.length} characters, more than the speech limit of ${config.speechMaxChars} characters (PAGEGLEAN_SPEECH_MAX_CHARS). Send a shorter text, or split it into parts.`,
      413,
    );
  }
  const apiKey = request.apiKey?.trim() || settings.apiKey;
  if (!apiKey) {
    throw new ScrapeError(
      'SPEECH_NOT_CONFIGURED',
      'The speech endpoint is configured without an operator key, and this request sent no caller key, so no audio was made. Send your provider key in the apiKey field or the x-speech-api-key header, or ask the operator to set PAGEGLEAN_SPEECH_API_KEY.',
      501,
    );
  }
  const format: SpeechFormat = request.format ?? 'mp3';
  const voice = request.voice?.trim() || settings.voice;
  const model = request.model?.trim() || settings.model;
  const endpoint = `${settings.baseUrl.replace(/\/+$/, '')}/audio/speech`;
  let status: number;
  let audio: Buffer;
  let providerContentType: string | null;
  try {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        input: text,
        voice,
        response_format: format,
        ...(request.speed !== undefined ? { speed: request.speed } : {}),
      }),
      signal: AbortSignal.timeout(config.webhookTimeoutMs * 6),
    });
    status = response.status;
    providerContentType = response.headers.get('content-type');
    audio = Buffer.from(await response.arrayBuffer());
  } catch {
    throw new ScrapeError(
      'SPEECH_FAILED',
      'The speech provider could not be reached. Check that the provider endpoint is running and that PAGEGLEAN_SPEECH_BASE_URL is right.',
      502,
    );
  }
  if (status < 200 || status >= 300) {
    throw new ScrapeError(
      'SPEECH_FAILED',
      `The speech provider answered with status ${status}. Check PAGEGLEAN_SPEECH_BASE_URL, the API key, PAGEGLEAN_SPEECH_MODEL and the voice name.`,
      502,
    );
  }
  if (audio.length === 0) {
    throw new ScrapeError('SPEECH_FAILED', 'The speech provider returned no audio.', 502);
  }
  if (audio.length > config.speechMaxBytes) {
    throw new ScrapeError(
      'SPEECH_FAILED',
      `The speech provider returned ${audio.length} bytes of audio, more than the limit of ${config.speechMaxBytes} bytes (PAGEGLEAN_SPEECH_MAX_BYTES), so the audio was not returned. Send a shorter text.`,
      502,
    );
  }
  return {
    audio,
    format,
    // The provider's own content type when it sent a usable audio
    // one; otherwise the type for the format that was asked for.
    contentType:
      providerContentType && providerContentType.startsWith('audio/')
        ? providerContentType
        : SPEECH_CONTENT_TYPES[format],
    model,
    voice,
  };
}
