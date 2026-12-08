import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, tinyWavBytes, type FixtureServer } from './fixtureServer.js';
import { listenApp, postJson, testConfig, type RunningApp } from './helpers.js';

// Media transcription: a scrape whose address serves an audio file.
// Without a transcription provider the scrape is refused with the
// plain configuration message; with one (a local stub here), the
// transcript comes back as the markdown with a warning saying the
// source was media. The media fetch itself goes through the same
// address guard as a page fetch, proven by the loopback block test.

interface TranscribeStub {
  baseUrl: string;
  requests: Array<{ contentType: string; body: string }>;
  close: () => Promise<void>;
}

function startTranscribeStub(): Promise<TranscribeStub> {
  const requests: Array<{ contentType: string; body: string }> = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk as Buffer));
    request.on('end', () => {
      requests.push({
        contentType: request.headers['content-type'] ?? '',
        body: Buffer.concat(chunks).toString('latin1'),
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ text: 'The stub transcript of the tone.' }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        requests,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

let fixtures: FixtureServer;
let stub: TranscribeStub;
let plainApp: RunningApp;
let transcribeApp: RunningApp;
let cappedApp: RunningApp;
let guardedApp: RunningApp;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  stub = await startTranscribeStub();
  plainApp = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-media-plain-')),
    }),
  );
  transcribeApp = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-media-stub-')),
      transcription: { baseUrl: stub.baseUrl, apiKey: 'stub-key', model: 'stub-whisper' },
    }),
  );
  cappedApp = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-media-capped-')),
      transcription: { baseUrl: stub.baseUrl, apiKey: 'stub-key', model: 'stub-whisper' },
      transcribeMaxEmbedded: 2,
    }),
  );
  guardedApp = await listenApp(
    testConfig({
      rateLimitMax: 100_000,
      dataDir: mkdtempSync(path.join(tmpdir(), 'pageglean-media-guarded-')),
    }),
  );
});

afterAll(async () => {
  await plainApp.close();
  await transcribeApp.close();
  await cappedApp.close();
  await guardedApp.close();
  await stub.close();
  await fixtures.close();
});

describe('scrape of a media URL', () => {
  it('serves a real generated WAV from the fixture server', () => {
    const bytes = tinyWavBytes();
    expect(bytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(bytes.length).toBe(44 + 1600);
  });

  it('refuses plainly when no transcription provider is configured', async () => {
    const result = await postJson(plainApp.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/media.wav`,
    });
    expect(result.status).toBe(400);
    expect(result.json.error.code).toBe('TRANSCRIPTION_NOT_CONFIGURED');
    expect(result.json.error.message).toContain('PAGEGLEAN_TRANSCRIBE_BASE_URL');
  });

  it('returns the transcript as markdown with a media warning when configured', async () => {
    const result = await postJson(transcribeApp.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/media.wav`,
    });
    expect(result.status).toBe(200);
    expect(result.json.markdown).toBe('The stub transcript of the tone.');
    expect(result.json.title).toBeNull();
    expect(result.json.links).toEqual([]);
    expect(result.json.snapshotId).toBeTruthy();
    const warning = (result.json.warnings as string[]).join(' ');
    expect(warning).toContain('audio file');
    expect(warning).toContain('stub-whisper');

    // The provider received the file as a multipart form, with the
    // configured model and the file's own name.
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]?.contentType).toContain('multipart/form-data');
    expect(stub.requests[0]?.body).toContain('stub-whisper');
    expect(stub.requests[0]?.body).toContain('media.wav');
    expect(stub.requests[0]?.body).toContain('RIFF');
  });

  it('fetches media through the same address guard as pages', async () => {
    const result = await postJson(guardedApp.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/media.wav`,
    });
    expect(result.status).toBe(400);
    expect(result.json.error.code).toBe('BLOCKED_ADDRESS');
  });
});

describe('scrape with the transcribeMedia option', () => {
  it('leaves embedded media alone when the option is not given', async () => {
    const before = stub.requests.length;
    const result = await postJson(transcribeApp.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/embed`,
    });
    expect(result.status).toBe(200);
    expect(result.json.markdown).toContain('Harbour Sounds');
    expect(result.json.markdown).not.toContain('Transcript of embedded');
    expect(stub.requests.length).toBe(before);
  });

  it('returns the page as normal with a settings warning when unconfigured', async () => {
    const result = await postJson(plainApp.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/embed`,
      transcribeMedia: true,
    });
    expect(result.status).toBe(200);
    expect(result.json.markdown).toContain('Harbour Sounds');
    expect(result.json.markdown).not.toContain('Transcript of embedded');
    const warnings = (result.json.warnings as string[]).join(' ');
    expect(warnings).toContain('PAGEGLEAN_TRANSCRIBE_BASE_URL');
    expect(warnings).toContain('PAGEGLEAN_TRANSCRIBE_API_KEY');
    expect(warnings).toContain('PAGEGLEAN_TRANSCRIBE_MODEL');
  });

  it('appends the transcript under a heading naming the media address', async () => {
    const before = stub.requests.length;
    const result = await postJson(transcribeApp.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/embed`,
      transcribeMedia: true,
    });
    expect(result.status).toBe(200);
    expect(result.json.markdown).toContain('Harbour Sounds');
    expect(result.json.markdown).toContain(
      `## Transcript of embedded audio: ${fixtures.baseUrl}/media.wav`,
    );
    expect(result.json.markdown).toContain('The stub transcript of the tone.');
    const warnings = (result.json.warnings as string[]).join(' ');
    expect(warnings).toContain('stub-whisper');
    expect(warnings).toContain(`${fixtures.baseUrl}/media.wav`);
    // Exactly one provider call, for the one embedded file.
    expect(stub.requests.length).toBe(before + 1);
    // The stored snapshot carries the same markdown the caller got.
    const snapshot = (await fetch(
      `${transcribeApp.baseUrl}/api/snapshots/${result.json.snapshotId}`,
    ).then((response) => response.json())) as { markdown: string };
    expect(snapshot.markdown).toContain('The stub transcript of the tone.');
  });

  it('transcribes at most the configured cap of embedded files', async () => {
    const before = stub.requests.length;
    const result = await postJson(cappedApp.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/embed-many`,
      transcribeMedia: true,
    });
    expect(result.status).toBe(200);
    const sections = result.json.markdown.match(/## Transcript of embedded audio:/g) ?? [];
    expect(sections).toHaveLength(2);
    expect(result.json.markdown).toContain('media.wav?position=1');
    expect(result.json.markdown).toContain('media.wav?position=2');
    expect(result.json.markdown).not.toContain('media.wav?position=3');
    const warnings = (result.json.warnings as string[]).join(' ');
    expect(warnings).toContain('only the first 2 were transcribed');
    expect(stub.requests.length).toBe(before + 2);
  });

  it('sends embedded media through the guard, not around it', async () => {
    const before = stub.requests.length;
    const result = await postJson(transcribeApp.baseUrl, '/api/scrape', {
      url: `${fixtures.baseUrl}/embed-guarded`,
      transcribeMedia: true,
    });
    expect(result.status).toBe(200);
    expect(result.json.markdown).toContain('Guarded Tone');
    expect(result.json.markdown).not.toContain('Transcript of embedded');
    const warnings = (result.json.warnings as string[]).join(' ');
    expect(warnings).toContain('was not transcribed');
    expect(warnings).toContain('user:pass@');
    // The guarded address was refused before any fetch, so the
    // provider never saw a file for it.
    expect(stub.requests.length).toBe(before);
  });
});
