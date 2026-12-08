import type { AppConfig } from '../config.js';

// Media transcription: when a scrape URL turns out to serve an audio
// or video file instead of a page, the bytes are sent to an
// OpenAI-compatible transcription endpoint the operator configured
// (base URL, key, model) and the transcript comes back as the
// result's markdown. The endpoint is the operator's own
// configuration, so it is called directly; it is never derived from
// the URL being scraped. The key is sent only to that endpoint and
// never logged or served back.
//
// Sending a media file to the endpoint means the file leaves this
// machine. That is the operator's choice, made by configuring the
// provider; with no provider configured, a media URL is refused with
// the plain message below instead of being read as if it were a page.

export class TranscriptionError extends Error {}

export const TRANSCRIBE_NOT_CONFIGURED_MESSAGE =
  'This address serves a media file, not a page, and no transcription provider is configured on this server. Set PAGEGLEAN_TRANSCRIBE_BASE_URL, PAGEGLEAN_TRANSCRIBE_API_KEY and PAGEGLEAN_TRANSCRIBE_MODEL to transcribe media files, or scrape a page address instead.';

// The same missing-settings message for the embedded case: the page
// itself was read as normal, only its embedded media went
// untranscribed, and the warning says exactly that.
export const EMBEDDED_TRANSCRIBE_NOT_CONFIGURED_MESSAGE =
  'The page embeds audio or video files, and no transcription provider is configured on this server, so they were not transcribed. Set PAGEGLEAN_TRANSCRIBE_BASE_URL, PAGEGLEAN_TRANSCRIBE_API_KEY and PAGEGLEAN_TRANSCRIBE_MODEL to transcribe embedded media.';

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export function transcriptionConfigured(config: AppConfig): boolean {
  return config.transcription !== null;
}

type FetchFn = (url: string, init: Record<string, unknown>) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}>;

// Sends media bytes to the configured endpoint as a multipart form
// and returns the transcript text. Throws TranscriptionError with a
// plain message on any failure.
export async function transcribeMedia(
  config: AppConfig,
  bytes: Buffer,
  filename: string,
  contentType: string,
  fetchFn: FetchFn = fetch as unknown as FetchFn,
): Promise<{ text: string; model: string }> {
  const settings = config.transcription;
  if (!settings) {
    throw new TranscriptionError(TRANSCRIBE_NOT_CONFIGURED_MESSAGE);
  }
  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(bytes)], { type: contentType || 'application/octet-stream' }),
    filename,
  );
  form.append('model', settings.model);
  const endpoint = `${settings.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`;
  let responseText: string;
  let status: number;
  try {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${settings.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(config.webhookTimeoutMs * 6),
    });
    status = response.status;
    responseText = await response.text();
  } catch {
    throw new TranscriptionError(
      'The transcription provider could not be reached. Check that the provider endpoint is running and that PAGEGLEAN_TRANSCRIBE_BASE_URL is right.',
    );
  }
  if (responseText.length > MAX_RESPONSE_BYTES) {
    throw new TranscriptionError('The transcription provider answered with more data than PageGlean will read.');
  }
  if (status < 200 || status >= 300) {
    throw new TranscriptionError(
      `The transcription provider answered with status ${status}. Check PAGEGLEAN_TRANSCRIBE_BASE_URL, PAGEGLEAN_TRANSCRIBE_API_KEY and PAGEGLEAN_TRANSCRIBE_MODEL.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseText);
  } catch {
    throw new TranscriptionError('The transcription provider did not answer with JSON.');
  }
  const text = (parsed as { text?: unknown }).text;
  if (typeof text !== 'string' || text.trim() === '') {
    throw new TranscriptionError('The transcription provider returned no transcript text.');
  }
  return { text, model: settings.model };
}
