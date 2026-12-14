import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { ScrapeError } from '../guard/errors.js';
import { synthesizeSpeech } from '../llm/speech.js';
import type { ConcurrencyGate } from '../security/inbound.js';
import { logEvent } from '../security/log.js';
import {
  describeIssues,
  methodNotAllowed,
  rateLimitOrReply,
  requestIdOf,
  type Limiter,
} from './shared.js';

// POST /api/speech: text in, audio bytes out, through the speech
// endpoint the operator configured. The answer is the audio itself,
// with the model and voice named in headers so a caller can tell what
// made it. Unconfigured, the endpoint answers 501 with the settings
// to set; PageGlean has no voice of its own to fall back on. A caller
// key travels in the apiKey field or the x-speech-api-key header and
// goes only to the operator's endpoint.

const speechRequest = z
  .object({
    text: z
      .string({ error: 'Send a JSON body with a text field.' })
      .min(1, 'The text field is empty. Send the words to speak.')
      .max(100_000, 'The text is longer than 100000 characters. Send a shorter text.'),
    voice: z.string().min(1).max(100).optional(),
    format: z.enum(['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm']).optional(),
    speed: z
      .number()
      .min(0.25, 'speed can be 0.25 at the lowest.')
      .max(4, 'speed can be 4 at the highest.')
      .optional(),
    model: z.string().min(1).max(200).optional(),
    apiKey: z.string().min(1).max(500).optional(),
  })
  .strict();

export interface SpeechRoutesDeps {
  config: AppConfig;
  limiter: Limiter;
  gate: ConcurrencyGate;
}

export function registerSpeechRoutes(app: Express, deps: SpeechRoutesDeps): void {
  const { config, limiter, gate } = deps;

  app.post('/api/speech', async (request: Request, response: Response, next) => {
    if (!rateLimitOrReply(limiter, request, response)) return;
    if (!(await gate.acquire(request.signal))) {
      logEvent('warn', 'concurrency_limited', {
        requestId: requestIdOf(response),
        path: request.path,
      });
      response
        .status(429)
        .setHeader('Retry-After', '5')
        .json({
          error: {
            code: 'TOO_MANY_CONCURRENT',
            message: 'The server is busy with other work. Try again in a few seconds.',
            requestId: requestIdOf(response),
          },
        });
      return;
    }
    try {
      const parsed = speechRequest.safeParse(request.body);
      if (!parsed.success) {
        throw new ScrapeError('INVALID_REQUEST', describeIssues(parsed.error));
      }
      const headerKey = request.header('x-speech-api-key');
      const result = await synthesizeSpeech(config, {
        ...parsed.data,
        ...(headerKey ? { apiKey: headerKey } : {}),
      });
      logEvent('info', 'speech_synthesized', {
        requestId: requestIdOf(response),
        model: result.model,
        format: result.format,
        bytes: result.audio.length,
        chars: parsed.data.text.length,
      });
      response
        .status(200)
        .setHeader('Content-Type', result.contentType)
        .setHeader('Content-Length', String(result.audio.length))
        .setHeader('X-PageGlean-Speech-Model', result.model)
        .setHeader('X-PageGlean-Speech-Voice', result.voice)
        .setHeader(
          'Content-Disposition',
          `attachment; filename="pageglean-speech.${result.format}"`,
        )
        .send(result.audio);
    } catch (error) {
      next(error);
    } finally {
      gate.release();
    }
  });
  app.all('/api/speech', (request: Request, response: Response) =>
    methodNotAllowed(request, response, 'POST', 'Send a JSON body with a text field.'),
  );
}
