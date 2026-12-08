import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { runCrawl } from '../src/crawl/crawler.js';
import { RecipeStore } from '../src/extract/recipes.js';
import { parseExtractionSchema } from '../src/extract/schema.js';
import { ExtractService } from '../src/extract/service.js';
import { JobStore } from '../src/jobs/store.js';
import { runBatch } from '../src/jobs/work.js';
import { MapService } from '../src/map/siteMap.js';
import { ScrapeService } from '../src/scrape/service.js';

// Scrapes a fixed set of public pages and exercises the crawl, map and
// batch modes against real sites, writing the measured results to
// docs/live-scrape-results.md. Every number in that file comes from a
// run of this script; nothing is typed in by hand. A page or mode that
// fails is recorded as a failure with the error message, not dropped
// from the list.

const URLS = [
  'https://en.wikipedia.org/wiki/Web_scraping',
  'https://developer.mozilla.org/en-US/docs/Web/JavaScript',
  'https://www.rfc-editor.org/rfc/rfc9110.html',
  'https://nodejs.org/en/learn/getting-started/introduction-to-nodejs',
  'https://example.com/',
];

interface Row {
  url: string;
  outcome: string;
  engine: string;
  status: string;
  qualityScore: string;
  textLength: string;
  rawTokens: string;
  markdownTokens: string;
  savedPercent: string;
  timeMs: string;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const service = new ScrapeService(config);
  const rows: Row[] = [];

  for (const url of URLS) {
    console.log(`scraping ${url}`);
    try {
      const result = await service.scrape(url);
      rows.push({
        url,
        outcome: result.warnings.length > 0 ? `ok, with warnings: ${result.warnings.join(' ')}` : 'ok',
        engine: result.engine,
        status: String(result.status),
        qualityScore: String(result.quality.score),
        textLength: String(result.quality.textLength),
        rawTokens: String(result.tokens.rawHtml),
        markdownTokens: String(result.tokens.markdown),
        savedPercent: String(result.tokens.savedPercent),
        timeMs: String(result.fetchTimeMs),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      rows.push({
        url,
        outcome: `failed: ${detail}`,
        engine: '-',
        status: '-',
        qualityScore: '-',
        textLength: '-',
        rawTokens: '-',
        markdownTokens: '-',
        savedPercent: '-',
        timeMs: '-',
      });
    }
  }

  // Crawl: a shallow crawl of the Wikipedia article, following links on
  // the same host only.
  console.log('crawling https://en.wikipedia.org/wiki/Web_scraping');
  const store = new JobStore(config.jobTtlMs, config.maxStoredJobs);
  const crawlJob = store.create('crawl', 'https://en.wikipedia.org/wiki/Web_scraping');
  const crawlStarted = Date.now();
  await runCrawl(crawlJob, service, config, 'https://en.wikipedia.org/wiki/Web_scraping', {
    maxPages: 4,
    maxDepth: 1,
    includePatterns: [],
    excludePatterns: [],
    allowExternalLinks: false,
  });
  const crawlMs = Date.now() - crawlStarted;
  const crawlLines = [
    `- Pages scraped: ${crawlJob.pages.length} (${crawlJob.pages.map((page) => page.url).join(', ') || 'none'})`,
    `- Failures: ${crawlJob.failures.length}${crawlJob.failures.length > 0 ? ` (${crawlJob.failures.map((f) => `${f.url}: ${f.code}`).join('; ')})` : ''}`,
    `- URLs discovered: ${crawlJob.totalDiscovered}`,
    `- Note: ${crawlJob.note ?? 'the crawl ended because the queue ran out'}`,
    `- Time: ${crawlMs} ms`,
  ];

  // Map: MDN, which publishes a sitemap, with a modest limit.
  console.log('mapping https://developer.mozilla.org/');
  const mapService = new MapService(config);
  const mapStarted = Date.now();
  let mapLines: string[];
  try {
    const outcome = await mapService.map('https://developer.mozilla.org/', 50);
    mapLines = [
      `- URLs returned: ${outcome.count} (${outcome.fromSitemap} from the sitemap, ${outcome.fromWalk} from walking links)`,
      `- Truncated at the limit of 50: ${outcome.truncated ? 'yes' : 'no'}`,
      `- First URLs: ${outcome.urls.slice(0, 5).join(', ')}`,
      `- Time: ${Date.now() - mapStarted} ms`,
    ];
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    mapLines = [`- failed: ${detail}`];
  }

  // Batch: three known pages as one job.
  console.log('running a batch of three pages');
  const batchJob = store.create('batch');
  const batchStarted = Date.now();
  await runBatch(batchJob, service, [
    'https://example.com/',
    'https://nodejs.org/en/learn/getting-started/introduction-to-nodejs',
    'https://www.rfc-editor.org/rfc/rfc9110.html',
  ]);
  const batchLines = [
    `- Pages scraped: ${batchJob.pages.length} of 3 in ${Date.now() - batchStarted} ms`,
    ...batchJob.pages.map(
      (page) => `- ok: ${page.url} (HTTP ${page.status}, ${page.markdown.length} markdown characters)`,
    ),
    ...batchJob.failures.map((f) => `- failed: ${f.url}: ${f.code}: ${f.error}`),
  ];

  // Extract: the deterministic engine against two real pages, with a
  // small schema a caller might plausibly ask for.
  console.log('extracting from two pages');
  const extractDir = await mkdtemp(path.join(tmpdir(), 'pageglean-live-extract-'));
  const extractService = new ExtractService(config, service, null, new RecipeStore(extractDir));
  const pageSchema = parseExtractionSchema({
    type: 'object',
    fields: {
      title: { type: 'string' },
      description: { type: 'string' },
    },
  });
  const extractLines: string[] = [];
  for (const url of [
    'https://developer.mozilla.org/en-US/docs/Web/JavaScript',
    'https://www.rfc-editor.org/rfc/rfc9110.html',
  ]) {
    try {
      const result = await extractService.extractFromUrl(url, pageSchema);
      const found = Object.entries(result.fieldSources)
        .map(([field, source]) => `${field} from ${source}`)
        .join(', ');
      extractLines.push(
        `- ${url}: quality ${result.qualityScore ?? 'unknown'}; ${found || 'no fields found'}; missing: ${result.missing.join(', ') || 'none'}`,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      extractLines.push(`- ${url}: failed: ${detail}`);
    }
  }

  // Compare: the same schema across two documentation sites.
  console.log('comparing two pages');
  let compareLines: string[];
  try {
    const comparison = await extractService.compare(
      [
        'https://developer.mozilla.org/en-US/docs/Web/JavaScript',
        'https://nodejs.org/en/learn/getting-started/introduction-to-nodejs',
      ],
      pageSchema,
    );
    compareLines = comparison.rows.map((row) => {
      const cells = row.values
        .map((value, index) => {
          if (value === null || value === undefined) return 'not found';
          const text = String(value);
          return `${text.length > 60 ? `${text.slice(0, 57)}...` : text} (${row.fieldSources[index] ?? 'not found'})`;
        })
        .join(' | ');
      return `- ${row.field}: ${cells}`;
    });
    compareLines.push(
      `- Quality scores: ${comparison.sources.map((source) => `${source.url} ${source.qualityScore ?? 'failed'}`).join('; ')}`,
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    compareLines = [`- failed: ${detail}`];
  }

  const date = new Date().toISOString().slice(0, 10);
  const lines: string[] = [
    '# Live scrape results',
    '',
    `Measured on ${date} by running \`npm run live-check\` against the public web from the development machine. Token counts are estimates at four characters per token. Times include the robots.txt read and the per-host wait, so they are end-to-end scrape times, not bare download times.`,
    '',
    '## Single page scrapes',
    '',
    '| Page | Outcome | Engine | HTTP status | Quality score | Text characters | Raw HTML tokens (est.) | Markdown tokens (est.) | Tokens saved | Time (ms) |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map(
      (row) =>
        `| ${row.url} | ${row.outcome} | ${row.engine} | ${row.status} | ${row.qualityScore} | ${row.textLength} | ${row.rawTokens} | ${row.markdownTokens} | ${row.savedPercent}% | ${row.timeMs} |`,
    ),
    '',
    '## Crawl of https://en.wikipedia.org/wiki/Web_scraping (maxPages 4, maxDepth 1)',
    '',
    ...crawlLines,
    '',
    '## Map of https://developer.mozilla.org/ (limit 50)',
    '',
    ...mapLines,
    '',
    '## Batch of three pages',
    '',
    ...batchLines,
    '',
    '## Extract with a title and description schema',
    '',
    ...extractLines,
    '',
    '## Compare MDN and Node.js learn pages on the same schema',
    '',
    ...compareLines,
    '',
    'Notes:',
    '',
    '- example.com is a one-paragraph page. Its extracted text is shorter than the threshold that triggers a browser render, so its row shows an escalation attempt. On the machine these measurements were taken on, the render failed: that machine reaches the web through a proxy that serves the plain fetcher but drops Chromium requests (both plain and tunnelled requests were refused while this file was being prepared), so the fetch result was returned with a warning. Browser escalation against a live public site is therefore unverified here; it is covered instead by the fixture test in tests/scrape.test.ts, where the JavaScript fixture page renders and extracts correctly.',
    '- A failed row stays in the table with the error message. Dropping failures would make the tool look better than it is.',
    '',
  ];

  const outPath = path.resolve(process.cwd(), 'docs', 'live-scrape-results.md');
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, lines.join('\n'), 'utf8');
  console.log(`wrote ${outPath}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
