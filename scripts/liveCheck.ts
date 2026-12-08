import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { ScrapeService } from '../src/scrape/service.js';

// Scrapes a fixed set of public pages and writes the measured results to
// docs/live-scrape-results.md. Every number in that file comes from a run
// of this script; nothing is typed in by hand. A page that fails is
// recorded as a failure with the error message, not dropped from the list.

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

  const date = new Date().toISOString().slice(0, 10);
  const lines: string[] = [
    '# Live scrape results',
    '',
    `Measured on ${date} by running \`npm run live-check\` against the public web from the development machine. Token counts are estimates at four characters per token. Times include the robots.txt read and the per-host wait, so they are end-to-end scrape times, not bare download times.`,
    '',
    '| Page | Outcome | Engine | HTTP status | Quality score | Text characters | Raw HTML tokens (est.) | Markdown tokens (est.) | Tokens saved | Time (ms) |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map(
      (row) =>
        `| ${row.url} | ${row.outcome} | ${row.engine} | ${row.status} | ${row.qualityScore} | ${row.textLength} | ${row.rawTokens} | ${row.markdownTokens} | ${row.savedPercent}% | ${row.timeMs} |`,
    ),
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
