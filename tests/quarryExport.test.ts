import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  appendToPagesFile,
  markdownToPlainText,
  quarryRecordFromPage,
  toJsonl,
} from '../src/integrations/quarry.js';
import { startFixtureServer, type FixtureServer } from './fixtureServer.js';
import { jobResults, listenApp, postJson, testConfig, waitForJob, type RunningApp } from './helpers.js';

const execFileAsync = promisify(execFile);

// The Quarry handoff: stored PageGlean results become records in the
// shape Quarry's own reader accepts (exactly five string fields per
// line of pages.jsonl). The last test proves the shape against
// Quarry itself: it copies Quarry's source into a scratch directory,
// writes an export as its data/pages.jsonl, and runs Quarry's own
// build-index step, which skips malformed lines; the index must come
// out holding both exported pages.

const QUARRY_DIR = path.resolve(process.cwd(), '..', 'quarry');

let fixtures: FixtureServer;
let app: RunningApp;
let fileApp: RunningApp;
let pagesFile: string;

beforeAll(async () => {
  fixtures = await startFixtureServer();
  app = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: await mkdtemp(path.join(tmpdir(), 'pageglean-quarry-')),
    }),
  );
  const fileDir = await mkdtemp(path.join(tmpdir(), 'pageglean-quarry-file-'));
  pagesFile = path.join(fileDir, 'pages.jsonl');
  fileApp = await listenApp(
    testConfig({
      allowPrivateAddresses: true,
      rateLimitMax: 100_000,
      dataDir: await mkdtemp(path.join(tmpdir(), 'pageglean-quarry-file-data-')),
      quarryPagesPath: pagesFile,
    }),
  );
});

afterAll(async () => {
  await app.close();
  await fileApp.close();
  await fixtures.close();
});

async function scrapeForSnapshot(baseUrl: string, url: string): Promise<string> {
  const result = await postJson(baseUrl, '/api/scrape', { url });
  expect(result.status).toBe(200);
  return result.json.snapshotId as string;
}

describe('quarry records', () => {
  it('reduces markdown to plain text and collects the h1 and h2 headings', () => {
    const record = quarryRecordFromPage({
      url: 'https://example.com/gardens',
      title: null,
      markdown:
        '# Gardens of the North\n\nSome **bold** text with a [link](https://example.com/x) in it.\n\n## Planting\n\n- Peas\n- Beans\n\n| Crop | Month |\n| --- | --- |\n| Peas | May |',
    });
    expect(record.title).toBe('Gardens of the North');
    expect(record.headings).toBe('Gardens of the North Planting');
    expect(record.source).toBe('example.com');
    expect(record.text).toContain('Some bold text with a link in it.');
    expect(record.text).toContain('Crop Month Peas May');
    expect(record.text).not.toContain('**');
    expect(record.text).not.toContain('](');
  });

  it('prefers the title the scrape found over the first heading', () => {
    const record = quarryRecordFromPage({
      url: 'https://example.com/a',
      title: 'The Given Title',
      markdown: '# A Heading\n\nBody text.',
    });
    expect(record.title).toBe('The Given Title');
  });

  it('writes one JSON object per line with exactly the five fields', () => {
    const record = quarryRecordFromPage({
      url: 'https://example.com/a',
      title: 'T',
      markdown: '# T\n\nBody.',
    });
    const lines = toJsonl([record]).trim().split('\n');
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(['headings', 'source', 'text', 'title', 'url']);
    for (const value of Object.values(parsed)) expect(typeof value).toBe('string');
  });

  it('appends to a pages file, skipping addresses already in it', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pageglean-quarry-append-'));
    const file = path.join(dir, 'pages.jsonl');
    const first = quarryRecordFromPage({
      url: 'https://example.com/a',
      title: 'A',
      markdown: '# A\n\nOne.',
    });
    const second = quarryRecordFromPage({
      url: 'https://example.com/b',
      title: 'B',
      markdown: '# B\n\nTwo.',
    });
    expect(await appendToPagesFile(file, [first])).toEqual({ appended: 1, skippedDuplicates: 0 });
    expect(await appendToPagesFile(file, [first, second])).toEqual({
      appended: 1,
      skippedDuplicates: 1,
    });
    const lines = (await readFile(file, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(markdownToPlainText('# A\n\nOne.')).toBe('A One.');
  });
});

describe('POST /api/export/quarry', () => {
  it('exports stored snapshots as records and JSON Lines', async () => {
    const articleId = await scrapeForSnapshot(app.baseUrl, `${fixtures.baseUrl}/article`);
    const tableId = await scrapeForSnapshot(app.baseUrl, `${fixtures.baseUrl}/table`);
    const result = await postJson(app.baseUrl, '/api/export/quarry', {
      snapshotIds: [articleId, tableId],
    });
    expect(result.status).toBe(200);
    expect(result.json.count).toBe(2);
    expect(result.json.written).toBe(false);
    const urls = (result.json.records as Array<{ url: string }>).map((record) => record.url);
    expect(urls).toContain(`${fixtures.baseUrl}/article`);
    expect(urls).toContain(`${fixtures.baseUrl}/table`);
    const article = (result.json.records as Array<{ url: string; text: string }>).find(
      (record) => record.url.endsWith('/article'),
    );
    expect(article?.text.toLowerCase()).toContain('garden');
    const lines = (result.json.jsonl as string).trim().split('\n');
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(parsed).sort()).toEqual(['headings', 'source', 'text', 'title', 'url']);
    }
  });

  it('exports a finished batch job by its ID', async () => {
    const started = await postJson(app.baseUrl, '/api/batch', {
      urls: [`${fixtures.baseUrl}/article`, `${fixtures.baseUrl}/table`],
    });
    expect(started.status).toBe(202);
    const summary = await waitForJob(app.baseUrl, 'batch', started.json.id);
    expect(summary.status).toBe('done');
    const results = await jobResults(app.baseUrl, 'batch', started.json.id);
    expect(results.pages).toHaveLength(2);
    const result = await postJson(app.baseUrl, '/api/export/quarry', { jobId: started.json.id });
    expect(result.status).toBe(200);
    expect(result.json.count).toBe(2);
  });

  it('refuses an unknown job and an unknown snapshot plainly', async () => {
    const noJob = await postJson(app.baseUrl, '/api/export/quarry', { jobId: 'no-such-job' });
    expect(noJob.status).toBe(404);
    expect(noJob.json.error.code).toBe('JOB_NOT_FOUND');
    const noSnapshot = await postJson(app.baseUrl, '/api/export/quarry', {
      snapshotIds: ['no-such-snapshot'],
    });
    expect(noSnapshot.status).toBe(404);
    expect(noSnapshot.json.error.code).toBe('SNAPSHOT_NOT_FOUND');
    const neither = await postJson(app.baseUrl, '/api/export/quarry', {});
    expect(neither.status).toBe(400);
  });

  it('appends to the configured Quarry pages file, skipping duplicates', async () => {
    const articleId = await scrapeForSnapshot(fileApp.baseUrl, `${fixtures.baseUrl}/article`);
    const tableId = await scrapeForSnapshot(fileApp.baseUrl, `${fixtures.baseUrl}/table`);
    const first = await postJson(fileApp.baseUrl, '/api/export/quarry', {
      snapshotIds: [articleId, tableId],
    });
    expect(first.status).toBe(200);
    expect(first.json.written).toBe(true);
    expect(first.json.appended).toBe(2);
    // The server's own file path is not served back to callers.
    expect(first.json.path).toBeUndefined();
    const second = await postJson(fileApp.baseUrl, '/api/export/quarry', {
      snapshotIds: [articleId],
    });
    expect(second.json.appended).toBe(0);
    expect(second.json.skippedDuplicates).toBe(1);
    const lines = (await readFile(pagesFile, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
  });
});

describe('the handoff against Quarry itself', () => {
  it('is indexed by Quarry\u2019s own build step, both pages counted', async (context) => {
    if (!existsSync(path.join(QUARRY_DIR, 'src', 'build-index.ts'))) {
      context.skip();
      return;
    }
    const articleId = await scrapeForSnapshot(app.baseUrl, `${fixtures.baseUrl}/article`);
    const tableId = await scrapeForSnapshot(app.baseUrl, `${fixtures.baseUrl}/table`);
    const exported = await postJson(app.baseUrl, '/api/export/quarry', {
      snapshotIds: [articleId, tableId],
    });
    expect(exported.status).toBe(200);

    const scratch = await mkdtemp(path.join(tmpdir(), 'pageglean-quarry-e2e-'));
    await cp(path.join(QUARRY_DIR, 'src'), path.join(scratch, 'src'), { recursive: true });
    await mkdir(path.join(scratch, 'data'), { recursive: true });
    await writeFile(path.join(scratch, 'data', 'pages.jsonl'), exported.json.jsonl as string, 'utf8');
    const { stdout } = await execFileAsync('node', ['src/build-index.ts'], {
      cwd: scratch,
      timeout: 60_000,
    });
    // Quarry's reader skips malformed lines and its build step
    // reports what it indexed: both exported pages must be in.
    expect(stdout).toContain('indexed 2 docs');
    const index = JSON.parse(await readFile(path.join(scratch, 'data', 'index.json'), 'utf8')) as {
      docs?: unknown[];
      postings?: Record<string, unknown>;
    };
    expect(Array.isArray(index.docs) ? index.docs.length : 0).toBe(2);
    // A word from the article's text is in the index's postings
    // (Quarry stems, so the article's "gardens" is filed as "garden").
    expect(index.postings?.garden).toBeDefined();
  });
});
