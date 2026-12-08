import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';
import { embeddingsForText } from '../src/embeddings/client.js';
import { chatComplete } from '../src/llm/client.js';

// The Ollama provider preset: PAGEGLEAN_LLM_PROVIDER=ollama fills the
// language model and embeddings settings with the local
// OpenAI-compatible endpoint defaults, the key optional. The proof
// runs against a stub shaped like Ollama's OpenAI-compatible
// responses; no test reaches a real Ollama server. The stub records
// the model names and the authorization header it was sent, so the
// tests can show which defaults the preset actually used.

interface StubCall {
  path: string;
  authorization: string | undefined;
  body: string;
}

interface Stub {
  baseUrl: string;
  calls: StubCall[];
  close: () => Promise<void>;
}

function startOllamaStub(): Promise<Stub> {
  const calls: StubCall[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk as Buffer));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      calls.push({
        path: request.url ?? '',
        authorization: request.headers.authorization,
        body,
      });
      const sent = JSON.parse(body) as { model?: string; input?: string | string[] };
      if ((request.url ?? '').endsWith('/chat/completions')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'chatcmpl-stub',
            object: 'chat.completion',
            model: sent.model,
            choices: [
              { index: 0, message: { role: 'assistant', content: 'ollama stub answer' } },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          }),
        );
        return;
      }
      if ((request.url ?? '').endsWith('/embeddings')) {
        const inputs = Array.isArray(sent.input) ? sent.input : [sent.input ?? ''];
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            object: 'list',
            data: inputs.map((_, index) => ({
              object: 'embedding',
              index,
              embedding: [0.1, 0.2, 0.3],
            })),
            model: sent.model,
          }),
        );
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

beforeAll(async () => {
  stub = await startOllamaStub();
});

afterAll(async () => {
  await stub.close();
});

describe('the ollama provider preset', () => {
  it('fills the local endpoint defaults for both layers, key optional', () => {
    const config = loadConfig({ PAGEGLEAN_LLM_PROVIDER: 'ollama' });
    expect(config.llm).toEqual({
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'ollama',
      model: 'qwen2.5:1.5b',
    });
    expect(config.embeddings).toEqual({
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'ollama',
      model: 'nomic-embed-text',
    });
    // The preset does not invent a transcription provider: Ollama
    // has no transcription endpoint in this shape.
    expect(config.transcription).toBeNull();
  });

  it('lets an explicit variable override the part it names', () => {
    const config = loadConfig({
      PAGEGLEAN_LLM_PROVIDER: 'ollama',
      PAGEGLEAN_LLM_MODEL: 'llama3.2:3b',
      PAGEGLEAN_EMBEDDINGS_BASE_URL: 'http://127.0.0.1:9999/v1',
    });
    expect(config.llm?.model).toBe('llama3.2:3b');
    expect(config.llm?.baseUrl).toBe('http://127.0.0.1:11434/v1');
    expect(config.embeddings?.baseUrl).toBe('http://127.0.0.1:9999/v1');
    expect(config.embeddings?.model).toBe('nomic-embed-text');
  });

  it('rejects an unknown provider name, naming the variable and the preset', () => {
    expect(() => loadConfig({ PAGEGLEAN_LLM_PROVIDER: 'someone-else' })).toThrowError(
      ConfigError,
    );
    expect(() => loadConfig({ PAGEGLEAN_LLM_PROVIDER: 'someone-else' })).toThrowError(
      /PAGEGLEAN_LLM_PROVIDER must be ollama/,
    );
  });

  it('answers a chat call through the preset, with the preset model and key', async () => {
    const config = loadConfig({
      PAGEGLEAN_LLM_PROVIDER: 'ollama',
      PAGEGLEAN_LLM_BASE_URL: stub.baseUrl,
      PAGEGLEAN_EMBEDDINGS_BASE_URL: stub.baseUrl,
    });
    const before = stub.calls.length;
    const result = await chatComplete(config, [{ role: 'user', content: 'Say something.' }]);
    expect(result.content).toBe('ollama stub answer');
    expect(result.model).toBe('qwen2.5:1.5b');
    const call = stub.calls[before];
    expect(call?.path).toBe('/v1/chat/completions');
    expect(call?.authorization).toBe('Bearer ollama');
    expect(JSON.parse(call?.body ?? '{}').model).toBe('qwen2.5:1.5b');
  });

  it('answers an embeddings call through the preset, with the preset model', async () => {
    const config = loadConfig({
      PAGEGLEAN_LLM_PROVIDER: 'ollama',
      PAGEGLEAN_LLM_BASE_URL: stub.baseUrl,
      PAGEGLEAN_EMBEDDINGS_BASE_URL: stub.baseUrl,
    });
    const before = stub.calls.length;
    const block = await embeddingsForText(config, 'A short piece of text to embed.');
    expect(block.model).toBe('nomic-embed-text');
    expect(block.chunks.length).toBeGreaterThan(0);
    expect(block.chunks[0]?.vector).toEqual([0.1, 0.2, 0.3]);
    const call = stub.calls[before];
    expect(call?.path).toBe('/v1/embeddings');
    expect(call?.authorization).toBe('Bearer ollama');
    expect(JSON.parse(call?.body ?? '{}').model).toBe('nomic-embed-text');
  });
});
