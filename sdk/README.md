# pageglean

TypeScript client for a PageGlean server. It wraps the whole PageGlean API: one method per operation in the server's OpenAPI document, with typed requests and responses, and errors that carry the server's status, code and message.

The package has no runtime dependencies. It uses the platform fetch and runs on Node 20 or later, in both ES module and CommonJS projects.

## Install

```sh
npm install pageglean
```

## Use

```ts
import { PageGlean } from 'pageglean';

const client = new PageGlean({
  baseUrl: 'http://localhost:3000',
  apiKey: 'pg-...', // a PageGlean API key, when the server requires keys
});

const page = await client.scrape('https://example.com/article');
console.log(page.title, page.markdown);
```

Two credentials exist, kept separate as they are on the server:

- `apiKey`: a `pg-` API key for the data endpoints. The client sends it as `Authorization: Bearer <key>`.
- `adminToken`: the operator token, used only by the key management methods (`createKey`, `listKeys`, `keyUsage`, `revokeKey`, `rotateKey`).

## Options

- `baseUrl` (string, default `http://localhost:3000`): the server address.
- `apiKey` (string): a `pg-` key for the data endpoints.
- `adminToken` (string): the operator token for the key methods.
- `timeoutMs` (number, default: no limit): how long one request may take before it fails with a `PageGleanError` whose code is `TIMEOUT`. For streamed responses the limit covers the wait for the response to start, not the stream.
- `fetchFn` (function, default: the global fetch): the fetch implementation to call.
- `pollDelayMs` (number, default 1000) and `pollTimeoutMs` (number, default 600000): how the `waitForCrawl` and `waitForBatch` helpers poll.

## Errors

A refused or failed request throws `PageGleanError`. It carries:

- `message`: the server's own message, or a plain description when the server could not be reached.
- `code`: the server's error code, or `NETWORK` when the server could not be reached, or `TIMEOUT` when the request passed `timeoutMs`.
- `status`: the HTTP status, or 0 when no response arrived.
- `requestId`: the server's request ID, when it sent one.

```ts
import { PageGleanError } from 'pageglean';

try {
  await client.scrape('not a url');
} catch (error) {
  if (error instanceof PageGleanError) {
    console.log(error.status, error.code, error.message);
  }
}
```

## Methods

Server and spec: `health`, `metrics`, `read`, `openapi`, `configSummary`, `jobs`.

Reading pages: `scrape`, `extract`, `pickPreview`, `compare`, `inferSchema`, `ask`, `entities`, `map`, `search`, `parse`, `parseRemote`, `speech`, `browserCapture`, `createBrowserProfile`, `listBrowserProfiles`, `getBrowserProfile`, `deleteBrowserProfile`.

Crawls: `startCrawl`, `getCrawl`, `crawlResults`, `streamCrawl`, `waitForCrawl`, `cancelCrawl`, `pauseCrawl`, `resumeCrawl`, `crawlScript`.

Batches: `startBatch`, `getBatch`, `batchResults`, `streamBatch`, `waitForBatch`, `cancelBatch`, `pauseBatch`, `resumeBatch`.

Snapshots: `listSnapshots`, `getSnapshot`, `getSnapshotHtml`, `reextractSnapshot`.

Recipes: `listRecipes`, `saveRecipe`, `getRecipe`, `deleteRecipe`.

Monitors: `createMonitor`, `listMonitors`, `getMonitor`, `listMonitorChanges`, `checkMonitor`, `deleteMonitor`.

Schedules: `createSchedule`, `listSchedules`, `getSchedule`, `runSchedule`, `deleteSchedule`.

Export: `exportToQuarry`.

Keys (admin token): `createKey`, `listKeys`, `keyUsage`, `revokeKey`, `rotateKey`.

Admin session: `createAdminSession`, `getAdminSession`, `deleteAdminSession`.

Every operation in the API has a method above: 65 operations, 65 methods, plus the polling helpers `waitForCrawl` and `waitForBatch`, `scrapeWithPreset`, and `summarizeUsage`.

## Presets and token accounting

`client.scrapeWithPreset(url, 'agent')` sends one of the four named presets (`reader`, `index`, `research`, `agent`); `SCRAPE_PRESETS` lists what each one fills in. Options set alongside the preset win over the preset's values. Scrape options also carry the page controls (headers, cookies, selectors, user agent, locale, timezone, wait-for, viewport, script with its opt-in, iframes and shadow DOM) and output shaping (format, fit markdown, chunking, token budget, retention, markdown style), retry, proxies, the CAPTCHA hook and cache controls, typed as the API accepts them.

`summarizeUsage(results, pricePerThousandTokens?)` adds up the token numbers results already carry: estimated markdown tokens, raw HTML estimates, and provider-reported language model tokens. A cost figure appears only when a price is supplied, as an estimate at that price.

`client.speech(text, options)` returns the audio bytes with the content type, model and voice; when no speech endpoint is configured on the server it throws a `PageGleanError` with code `SPEECH_NOT_CONFIGURED` and status 501. `client.crawlScript(id)` returns the standalone scraper script for a crawl job as text.

A Python client with the same shape lives in `sdk/python/` in the repository.

## Development

```sh
npm install
npm run build   # writes dist/esm and dist/cjs, each with type declarations
npm test        # starts a real PageGlean server from this repository and calls it over HTTP
```
