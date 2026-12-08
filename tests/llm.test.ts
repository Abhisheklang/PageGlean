import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import {
  LLM_NOT_CONFIGURED_MESSAGE,
  chatComplete,
  jsonObjectFromText,
  llmConfigured,
} from '../src/llm/client.js';
import { transcribeMedia, transcriptionConfigured } from '../src/llm/transcribe.js';
import { testConfig } from './helpers.js';

// The language model provider layer: configuration rules, and the
// chat and transcription clients against a local stub endpoint. No
// test reaches a real provider; the stub records what it was sent so
// the tests can prove the key goes only to the configured endpoint,
// as a Bearer token, and that usage counts come back unchanged.

interface StubCall {
  path: string;
  authorization: string | undefined;
  contentType: string | undefined;
  body: Buffer;
}

interface Stub {
  baseUrl: string;
  calls: StubCall[];
  close: () => Promise<void>;
}

function startStub(mode: 'ok' | 'fail' | 'not-json'): Promise<Stub> {
  const calls: StubCall[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk as Buffer));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      calls.push({
        path: request.url ?? '',
        authorization: request.headers.authorization,
        contentType: request.headers['content-type'],
        body,
      });
      if (mode === 'fail') {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'stub failure' } }));
        return;
      }
      if (mode === 'not-json') {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('this is not json');
        return;
      }
      if ((request.url ?? '').endsWith('/chat/completions')) {
        const sent = JSON.parse(body.toString('utf8'));
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            model: sent.model,
            choices: [
              { index: 0, message: { role: 'assistant', content: 'stub answer' } },
            ],
            usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
          }),
        );
        return;
      }
      if ((request.url ?? '').endsWith('/audio/transcriptions')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ text: 'the stub transcript words' }));
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'unknown path' }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        calls,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

let stub: Stub;
let failingStub: Stub;
let notJsonStub: Stub;

beforeAll(async () => {
  stub = await startStub('ok');
  failingStub = await startStub('fail');
  notJsonStub = await startStub('not-json');
});

afterAll(async () => {
  await stub.close();
  await failingStub.close();
  await notJsonStub.close();
});

describe('provider configuration', () => {
  it('leaves the language model and transcription providers off by default', () => {
    const config = loadConfig({});
    expect(config.llm).toBeNull();
    expect(config.transcription).toBeNull();
    expect(llmConfigured(config)).toBe(false);
    expect(transcriptionConfigured(config)).toBe(false);
  });

  it('refuses a half configured language model provider, naming the missing part', () => {
    expect(() => loadConfig({ PAGEGLEAN_LLM_BASE_URL: 'http://127.0.0.1:9/v1' })).toThrowError(
      /PAGEGLEAN_LLM_API_KEY/,
    );
    expect(() =>
      loadConfig({
        PAGEGLEAN_LLM_BASE_URL: 'http://127.0.0.1:9/v1',
        PAGEGLEAN_LLM_API_KEY: 'key',
      }),
    ).toThrowError(/PAGEGLEAN_LLM_MODEL/);
  });

  it('refuses a half configured transcription provider, naming the missing part', () => {
    expect(() =>
      loadConfig({ PAGEGLEAN_TRANSCRIBE_MODEL: 'whisper-stub' }),
    ).toThrowError(/PAGEGLEAN_TRANSCRIBE_BASE_URL/);
  });

  it('reads a full provider setup', () => {
    const config = loadConfig({
      PAGEGLEAN_LLM_BASE_URL: 'http://127.0.0.1:9/v1',
      PAGEGLEAN_LLM_API_KEY: 'llm-key',
      PAGEGLEAN_LLM_MODEL: 'chat-stub',
      PAGEGLEAN_TRANSCRIBE_BASE_URL: 'http://127.0.0.1:9/v1',
      PAGEGLEAN_TRANSCRIBE_API_KEY: 'tr-key',
      PAGEGLEAN_TRANSCRIBE_MODEL: 'whisper-stub',
    });
    expect(config.llm).toEqual({
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'llm-key',
      model: 'chat-stub',
    });
    expect(config.transcription).toEqual({
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'tr-key',
      model: 'whisper-stub',
    });
  });
});

describe('chatComplete', () => {
  it('returns the answer and the endpoint usage counts, sending the key as a Bearer token', async () => {
    const config = testConfig({
      llm: { baseUrl: stub.baseUrl, apiKey: 'llm-secret-key', model: 'chat-stub' },
    });
    const before = stub.calls.length;
    const result = await chatComplete(config, [
      { role: 'system', content: 'Answer briefly.' },
      { role: 'user', content: 'Say something.' },
    ]);
    expect(result.content).toBe('stub answer');
    expect(result.model).toBe('chat-stub');
    expect(result.usage).toEqual({ promptTokens: 11, completionTokens: 7, totalTokens: 18 });
    const call = stub.calls[before];
    expect(call?.path).toBe('/v1/chat/completions');
    expect(call?.authorization).toBe('Bearer llm-secret-key');
    const sent = JSON.parse(call?.body.toString('utf8') ?? '{}');
    expect(sent.model).toBe('chat-stub');
    expect(sent.messages).toHaveLength(2);
  });

  it('refuses plainly when no provider is configured, without any call', async () => {
    const config = testConfig({});
    await expect(chatComplete(config, [{ role: 'user', content: 'Hi.' }])).rejects.toThrowError(
      LLM_NOT_CONFIGURED_MESSAGE,
    );
  });

  it('reports a failing endpoint by status, without the key in the message', async () => {
    const config = testConfig({
      llm: { baseUrl: failingStub.baseUrl, apiKey: 'llm-secret-key', model: 'chat-stub' },
    });
    const error = await chatComplete(config, [{ role: 'user', content: 'Hi.' }]).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('status 500');
    expect((error as Error).message).not.toContain('llm-secret-key');
  });

  it('reports a non-JSON answer plainly', async () => {
    const config = testConfig({
      llm: { baseUrl: notJsonStub.baseUrl, apiKey: 'k', model: 'chat-stub' },
    });
    await expect(chatComplete(config, [{ role: 'user', content: 'Hi.' }])).rejects.toThrowError(
      /did not answer with JSON/,
    );
  });
});

describe('jsonObjectFromText', () => {
  it('finds an object inside prose and fences, and refuses other shapes', () => {
    expect(jsonObjectFromText('Here it is: {"a": 1} done')).toEqual({ a: 1 });
    expect(jsonObjectFromText('```json\n{"a": {"b": 2}}\n```')).toEqual({ a: { b: 2 } });
    expect(jsonObjectFromText('[1, 2, 3]')).toBeNull();
    expect(jsonObjectFromText('no object here')).toBeNull();
    expect(jsonObjectFromText('{broken')).toBeNull();
  });
});

describe('transcribeMedia', () => {
  it('sends the file as multipart form with the model, and returns the transcript', async () => {
    const config = testConfig({
      transcription: { baseUrl: stub.baseUrl, apiKey: 'tr-secret-key', model: 'whisper-stub' },
    });
    const before = stub.calls.length;
    const result = await transcribeMedia(
      config,
      Buffer.from('fake audio bytes'),
      'clip.wav',
      'audio/wav',
    );
    expect(result.text).toBe('the stub transcript words');
    expect(result.model).toBe('whisper-stub');
    const call = stub.calls[before];
    expect(call?.path).toBe('/v1/audio/transcriptions');
    expect(call?.authorization).toBe('Bearer tr-secret-key');
    expect(call?.contentType).toContain('multipart/form-data');
    const bodyText = call?.body.toString('utf8') ?? '';
    expect(bodyText).toContain('whisper-stub');
    expect(bodyText).toContain('clip.wav');
    expect(bodyText).toContain('fake audio bytes');
  });

  it('refuses plainly when no transcription provider is configured', async () => {
    const config = testConfig({});
    await expect(
      transcribeMedia(config, Buffer.from('x'), 'clip.wav', 'audio/wav'),
    ).rejects.toThrowError(/PAGEGLEAN_TRANSCRIBE_BASE_URL/);
  });
});
