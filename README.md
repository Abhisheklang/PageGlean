<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo-mark-dark.svg">
    <img src="brand/logo-mark.svg" alt="The PageGlean mark: four corner brackets around one amber dot" width="96" height="96">
  </picture>
</p>

<h1 align="center">PageGlean</h1>

<p align="center">PageGlean is a web scraping tool that turns web pages into clean markdown and structured data for people building with LLMs.</p>

You give it a URL. It fetches the page, removes navigation, footers, cookie banners and other boilerplate, and returns the main content as markdown, together with the page title, description, links, and a receipt that shows how many tokens the markdown uses compared with the raw HTML. Pages that need JavaScript are rendered in a headless browser when the first fetch comes back with too little text.

Beyond one page, PageGlean can crawl a site, map a site's URLs without scraping them, scrape a list of URLs as one batch job, search the web and return the full content of the hits, and turn uploaded PDF, HTML and text files into markdown. It can also pull structured fields out of a page against a schema you supply, infer a schema from a page's own structured data, accept the fields described in plain words instead of a schema, compare the same fields across several sites, watch a page for changes, and run crawls and checks on a schedule. Every scrape is kept in a local snapshot archive, so an old result can be read back without fetching the page again. With a language model provider configured by the operator, some of these features can use it, as described under [Language model features](#language-model-features); without one, each of them either works deterministically or says plainly that a provider is needed. A command line and a TypeScript SDK are included.

PageGlean runs as a web app with an HTTP API. You can self-host it with Docker, or run it directly with Node.

## Contents

- [Run with Docker](#run-with-docker)
- [Run with Node](#run-with-node)
- [Use the API](#use-the-api)
- [API keys and the dashboard](#api-keys-and-the-dashboard)
- [What a scrape returns](#what-a-scrape-returns)
- [Extract structured data](#extract-structured-data)
- [Recipes](#recipes)
- [Compare pages](#compare-pages)
- [Crawl](#crawl)
- [Map](#map)
- [Batch](#batch)
- [Search](#search)
- [Parse a file](#parse-a-file)
- [Snapshot archive](#snapshot-archive)
- [Monitors](#monitors)
- [Schedules](#schedules)
- [Webhooks](#webhooks)
- [Streaming results](#streaming-results)
- [MCP server](#mcp-server)
- [Embeddings](#embeddings)
- [Language model features](#language-model-features)
- [Media transcription](#media-transcription)
- [Integrations](#integrations)
- [Playground](#playground)
- [Command line](#command-line)
- [TypeScript SDK](#typescript-sdk)
- [Safety and politeness](#safety-and-politeness)
- [Configuration](#configuration)
- [Development](#development)
- [Limits](#limits)
- [Screenshots](#screenshots)
- [Licence](#licence)

## Run with Docker

The published image is the quickest way to run PageGlean:

```sh
docker run -p 3000:3000 ghcr.io/abhisheklang/pageglean:latest
```

Then open http://localhost:3000 in a browser, or call the API as shown below.

To build the image from this repository instead, you need Docker with the Compose plugin:

```sh
docker compose up --build
```

## Run with Node

You need Node 20 or newer. Browser rendering also needs Python 3 with Playwright and its Chromium browser installed; without it, PageGlean still scrapes pages that do not need JavaScript.

```sh
npm install
npm run build
npm start
```

The server listens on port 3000 unless you set PORT.

## Use the API

Send a POST request to /api/scrape with a JSON body holding one field, url.

```sh
curl -X POST http://localhost:3000/api/scrape \
  -H 'Content-Type: application/json' \
  -d '{"url": "https://en.wikipedia.org/wiki/Web_scraping"}'
```

The response is JSON. The fields are described in the next section. A worked example with real output from a test run is in [docs/live-scrape-results.md](docs/live-scrape-results.md).

The body must be a JSON object with a url field and any of the options described below, at most 32 KB. Bodies with fields the API does not define are refused with a 400. Errors are JSON too, with a code, a message written for the person calling, and a request ID that matches the X-Request-Id response header.

The web page at / does the same thing in a browser: an app with sections for playing, jobs, the snapshot library, monitors, schedules, keys, the endpoint list and settings. Paste a URL and read the markdown and the receipt. See [Playground](#playground) for its schema builder, code snippets and shareable links.

The other endpoints share the same error shape and the same safety rules. Most request bodies are capped at 32 KB; the endpoints whose bodies carry lists (crawl, map, search, batch, extract, compare, recipes, schema inference, ask and entities) are capped at 256 KB.

The whole API is described as an OpenAPI document at GET /api/openapi.json: every route, method, request shape and error. A test compares the document against the routes the server actually registers, so the two cannot drift apart quietly.

## API keys and the dashboard

PageGlean is a single-operator tool. There are no user accounts and no sign-up: the person who runs the server holds one admin token, set in the environment as PAGEGLEAN_ADMIN_TOKEN, and that token is used once, to sign in to the dashboard and issue API keys. Callers then use keys, never the token.

A key looks like `pg-<id>-<secret>`. The full key is shown exactly once, in the response that creates it (and once more when it is rotated). The server stores only a salted hash of the secret, the key's name, its scopes, when it was created and last used, and whether it has been revoked, in `keys.json` in the data directory. A key carries one or more scopes: scrape, crawl, map, batch, extract, search, parse, and admin-read, which may read the key list and usage but never change anything. Each key also has its own limits: a requests-per-minute limit and a monthly request quota, set at creation or left at the server defaults. Usage is counted per key per day in `key-usage.json`, and GET /api/keys/{id}/usage reads it back.

- POST /api/keys creates a key and returns the secret once. GET /api/keys lists keys by metadata only.
- POST /api/keys/{id}/revoke stops a key working at once. POST /api/keys/{id}/rotate replaces the secret: the old key stops working immediately and the new one is shown once.
- Keys are sent as `Authorization: Bearer <key>` or in the `X-API-Key` header. A key in a URL is never accepted.
- A request past a key's per-minute limit or its monthly quota gets a 429 with a Retry-After header. A key without the scope an endpoint needs gets a 403 naming the scope.

Two modes decide whether keys are needed at all:

- Open mode (the default): no key is needed, as before. A key sent anyway is still checked, metered and limited, so turning keys on later changes nothing for callers already using one.
- Required mode (PAGEGLEAN_REQUIRE_KEYS=1): every data endpoint requires a valid key with the matching scope. The server refuses to start in this mode without an admin token, because there would be no way to issue the first key.

The dashboard is the playground's Keys section. It signs in with the admin token saved in the playground's Settings: the sign-in sets a session cookie that is httpOnly, SameSite=Strict and 30 minutes long, and the token itself is never put in a URL. From the section the operator creates keys (the secret appears once, with a copy button), reads usage, revokes and rotates. The API key also lives in Settings, held in the browser tab's session storage only, so the playground keeps working when keys are required; it is gone when the tab closes.

## What a scrape returns

- `url` and `finalUrl`: the URL you sent, and the URL after any redirects.
- `status`: the HTTP status of the final response.
- `title` and `description`: page metadata, when the page provides them.
- `markdown`: the cleaned main content.
- `links`: the page's links as absolute URLs, with duplicates and fragments removed.
- `engine`: `fetch` when a plain HTTP fetch was enough, `browser` when the page was rendered in a headless browser.
- `quality`: a score from 0 to 100 with the measurements behind it (extracted text length, link density, whether the browser was used). The score is a rough guide computed from those measurements, not a guarantee about a page.
- `tokens`: an estimate of the token count of the raw HTML and of the markdown, and the percentage saved. Token counts are estimated at four characters per token.
- `fetchTimeMs`: how long the scrape took, in milliseconds.
- `warnings`: anything that went wrong along the way but did not stop the scrape, for example a failed browser render after a thin fetch.
- `snapshotId`: the ID under which this scrape was stored in the snapshot archive, when the archive is on and had room for it.
- `embeddings`: when `includeEmbeddings` was sent and an embeddings endpoint is configured, the model name and one vector per markdown chunk, exactly as the endpoint returned them. See [Embeddings](#embeddings).

Five options change what a scrape does:

- `actions`: a short list of things to do in the browser before the page is read: wait (at most 10 seconds), scroll by a number of pixels, click an element by CSS selector, or type text into an element by selector. At most 10 actions. Actions run only in the browser renderer, under the same address policy as every other browser request; there is no way to run a script or download a file through them. A scrape that names actions is always read in the browser. An action that fails is named in `actionResults` and in `warnings`, never skipped silently.
- `includeScreenshot`: when true, the response carries `screenshot`, a base64 PNG of the rendered page's visible area. Screenshots larger than 2 MB are left out, with a warning saying so.
- `transcribeMedia`: when true, the audio and video files the page embeds are transcribed and their transcripts appended to the markdown, as described under [Media transcription](#media-transcription).
- `includeHtml`: when true, the response carries `html`, the page's raw HTML as fetched or rendered, cut at 1,000,000 characters with `htmlTruncated` set when the cut removed anything. The playground asks for it with every scrape so the raw page can stand beside the markdown.
- `privacyMode`: when true, the response carries `networkLog`, one entry for every request PageGlean itself made or decided about while reading the page: the URL, why it was fetched (`page`, `redirect`, `robots` or `subresource`), which engine made it, and the guard's decision. The log covers what PageGlean can see. For a page read by plain fetch that is the whole story: the page, its redirects and its robots.txt. For a browser-rendered page, subresources are counted from the browser's request interception and grouped by host and decision, because a rendered page can request hundreds of files; the log cannot see requests the browser makes outside that interception, such as its own update checks, and it does not list the contents of anything fetched.

A scrape can also ask for `format: "citations"`. The markdown then carries numbered references on its headings, and the response adds a `sources` list with one entry per source: its number, URL, title, fetch time and snapshot ID.

## Extract structured data

POST /api/extract reads a page and pulls out the fields named in a schema you supply.

```sh
curl -X POST http://localhost:3000/api/extract \
  -H 'Content-Type: application/json' \
  -d '{"url": "https://example.com/product", "schema": {"type": "object", "fields": {"name": {"type": "string"}, "price": {"type": "number"}, "inStock": {"type": "boolean"}}}}'
```

The schema is a JSON object with `type: "object"` and a `fields` map. Each field has a `type`: `string`, `number`, `boolean`, `array` (with an `items` type of string, number or boolean), or `object` with its own nested `fields`. A field may carry a `description`, which the extractor uses as extra wording to look for. A schema holds at most 50 fields, nested at most 4 levels deep.

The filling of fields is deterministic: no language model invents values. The engine looks, in order, at the page's JSON-LD blocks, its microdata, its OpenGraph and other meta tags, its tables, and finally its visible text, matching field names and descriptions against headings, definition lists, table rows and labelled values. The response holds:

- `data`: the extracted object. A field that could not be found is null, never a guess.
- `fieldSources`: where each found field came from: `json-ld`, `microdata`, `meta`, `table`, `text`, or `recipe` (see [Recipes](#recipes)).
- `missing`: the fields that were not found.
- `qualityScore`: the quality score of the underlying page.
- `snapshotId`: the snapshot the scrape was stored as, so the same extraction can be run again later without fetching.

Two options:

- `verifyVisually: true` renders the page in the browser and checks that each extracted text or number value actually appears in the rendered page's visible text. The response gains a `verified` map of field to true or false. It verifies presence only: a value that appears anywhere on the page counts as present, whether or not it sits where the field says it should.
- `format: "citations"` adds a `sources` list, as on a scrape, and a `citations` map naming the source number behind each found field.

Extraction can also run on a stored snapshot instead of a live page: send `snapshotId` instead of `url`, or POST the schema to /api/snapshots/{id}/reextract. Snapshot extraction fetches nothing; the stored HTML is the whole input. (Visual verification is the one exception: it renders the snapshot's URL live, because there is no stored rendering to check against.)

Two related endpoints sit beside extraction:

- POST /api/infer-schema, with a `url` or a `snapshotId`, proposes an extraction schema from the page itself: its JSON-LD types and properties first, then its microdata, then labelled values from definition lists and two-column tables. The response names the route that produced the schema as `schemaSource`: `deterministic`, or `provider` when a configured language model refined the names and descriptions and the refinement passed the same schema validation (see [Language model features](#language-model-features)). A page with none of those structures is refused with a message saying so. The inferred schema is an ordinary schema: send it back to /api/extract to pull the values out.
- Instead of a schema, /api/extract accepts `fields`: plain-language descriptions such as `"the price"`, `"the rating"` and `"whether it is in stock"`. A schema is built from the descriptions first (a deterministic parser reads simple descriptions; a configured provider may build the schema instead), the response records which route built it as `schemaSource`, and the extraction then runs as usual. Send either `schema` or `fields`, not both.

## Recipes

A recipe is a set of CSS selectors, one per field, saved for a host. When a recipe exists for a page's host, extraction tries the recipe's selectors first; a value a selector produces is reported with the source `recipe`, and the response sets `recipeUsed`.

- POST /api/recipes with a `url` (or a `host`) and a `fields` map of field name to CSS selector saves a recipe. Selectors are checked for validity when saved.
- POST /api/recipes with a `derive` object naming a `snapshotId` and a `schema` derives a recipe from an extraction of that snapshot: the selectors the engine inferred for the fields it found become the recipe, for you to confirm.
- GET /api/recipes lists the saved recipes; GET /api/recipes/{host} reads one; DELETE /api/recipes/{host} removes it.

A recipe can also carry browser actions: send an `actions` list (the same step shapes a scrape takes) with the `fields` form of POST /api/recipes, and an extraction for that host runs the steps in the browser before the page is read, so a value that appears only after a click or a typed input can still be extracted. The extraction response's warnings say the recipe's actions ran. Saving a recipe without an `actions` field leaves any saved actions in place; sending an empty list clears them.

Recipes heal. When a recipe's selector stops producing a value for a field but the deterministic engine finds the field anyway, the recipe is updated in place: the broken selector is replaced with the one the engine inferred (when it inferred one), a `healedCount` on the recipe goes up, and the extraction response names the field in `recipeHealed`. Recipes are stored as one JSON file, `recipes.json`, in the data directory; to share recipes with another PageGlean server, copy that file (or the output of GET /api/recipes) into the other server's data directory.

## Compare pages

POST /api/compare takes 2 to 10 URLs and one schema, extracts from each, and lines the results up field by field.

```sh
curl -X POST http://localhost:3000/api/compare \
  -H 'Content-Type: application/json' \
  -d '{"urls": ["https://a.example/product", "https://b.example/product"], "schema": {"type": "object", "fields": {"price": {"type": "number"}}}}'
```

The response holds one `sources` entry per URL, with its quality score, and one row per field: the field name, the value from each source in order, and where each value was found. A page that cannot be read becomes a column of nulls with the reason on its source entry, not a failed request: the comparison is the answer, and a missing column is part of it.

## Crawl

POST /api/crawl starts a crawl and answers 202 with a job ID. The crawl runs in the background; read it back with GET /api/crawl/{id} for status and progress, and GET /api/crawl/{id}/results for the pages. DELETE /api/crawl/{id} asks the crawl to stop.

```sh
curl -X POST http://localhost:3000/api/crawl \
  -H 'Content-Type: application/json' \
  -d '{"url": "https://example.com/", "maxPages": 25, "maxDepth": 2}'
```

Fields:

- `url` (required): where the crawl starts. The seed is always crawled.
- `maxPages`: pages to scrape before stopping, 1 to 100. Default 10. The crawl says in its note when it stopped for this limit.
- `maxDepth`: how far links are followed from the seed, 0 to 5. Default 2. The seed is depth 0.
- `includePatterns` and `excludePatterns`: up to 10 patterns each, matched against the whole URL of every discovered link. An asterisk matches any run of characters; every other character matches itself. A discovered URL must match at least one include pattern (when any are given) and no exclude pattern.
- `allowExternalLinks`: follow links to other hosts too. Default false; without it, a crawl stays on the seed's host.
- `goal`: a plain-language description of what the crawl is looking for. With a goal, the crawl visits the queued pages that look most relevant first, and each result page carries a `relevanceScore`. The scoring rule is plain word overlap: the goal is split into words, short and common words are dropped, and a candidate's score is the share of the remaining goal words that appear as whole words in the text being scored. Before a page is visited that text is its link's anchor text and the words in its address; after it is visited, its own score comes from its title and headings. No model is involved, and the same inputs always give the same score.
- `stopWhenScoreBelow`: with a goal, stop the crawl early when no queued page scores at or above this value (0 to 1). The crawl's note says when it stopped for this reason.
- `budget`: caps on the job, as an object with `maxTokens` (an estimated token total for the markdown the job produces, using the same four-characters-per-token estimate as a scrape receipt) and `maxDurationMs` (a wall-clock limit). When a cap is reached the job ends as done, its status and results carry `budgetReached` naming the cap (`maxTokens`, `maxDurationMs`, or `maxPages` for the page limit) and `tokensSpent`, and the pages gathered so far are kept.
- `autoTag`: when true, each finished page gets tags, recorded on the page in the results and on its snapshot's metadata. The method is deterministic and uses only the page's own words: words are counted with the title weighing three, each heading two, and the opening 1500 characters of the markdown one (the heading lines are part of that opening text, so a heading word scores three in all). Common words from a stop list, words shorter than three letters, and pure numbers never count. A word needs a score of at least three to become a tag, and at most five tags are kept, highest score first, ties broken alphabetically. The tags are the page's frequent words in its own vocabulary; no label set or model is involved.

The crawl is breadth-first, or goal-first when a goal is set. It seeds its queue from the site's sitemap as well as the seed page's links, de-duplicates URLs, and tracks at most 1000 discovered URLs. Every page goes through the ordinary scrape pipeline, so the address guard, robots rules and per-host spacing all apply. A page that fails, whether the fetch failed, robots refused it, or it answered with an HTTP error status, is listed in the results under `failures` with the reason, not dropped.

## Map

POST /api/map lists a site's URLs without scraping their content.

```sh
curl -X POST http://localhost:3000/api/map \
  -H 'Content-Type: application/json' \
  -d '{"url": "https://example.com/", "limit": 1000}'
```

The response holds the URL list, its count, how many URLs came from the sitemap and how many from walking links, and whether the list was cut at the limit. `limit` runs from 1 to 5000 and defaults to 1000. The map reads sitemap.xml (following one level of sitemap index, at most 10 child sitemaps) and walks links from the seed page, fetching at most 100 pages to read their links and going at most 3 levels deep. Discovered URLs are filtered through the site's robots.txt, and the walk stops once it has found at least as many candidate URLs as the limit asks for.

## Batch

POST /api/batch scrapes a list of URLs as one job, with the same status, results and cancel endpoints as a crawl, under /api/batch/{id}.

```sh
curl -X POST http://localhost:3000/api/batch \
  -H 'Content-Type: application/json' \
  -d '{"urls": ["https://example.com/", "https://example.com/about"]}'
```

A batch holds at most 50 URLs. Each URL is scraped in order through the ordinary pipeline; the results list the pages that succeeded, and the failures list names each URL that did not, with the reason. A batch accepts the same `budget` object as a crawl (`maxTokens`, `maxDurationMs`); when a cap is reached the job ends as done with `budgetReached` set and the pages gathered so far kept.

Jobs, both crawl and batch, are kept in memory only. The store holds at most 100 jobs and drops a finished job 30 minutes after it ends; a running job is never dropped. Restarting the server loses every job and its results. At most 2 jobs run at once and at most 20 more may wait; past that, a new job is refused with a 429. These numbers are configuration, listed below.

## Search

POST /api/search searches the web and returns the full scraped content of the hits, not snippets.

```sh
curl -X POST http://localhost:3000/api/search \
  -H 'Content-Type: application/json' \
  -d '{"query": "web scraping", "limit": 5}'
```

Fields: `query` (required, up to 300 characters) and `limit`, the number of results to return, 1 to 10, default 5. The response lists the scraped results and, separately, any hits that could not be scraped, with the reason.

PageGlean has no search index of its own and no search API key is configured for one, so search reads the public Bing results page through the guarded fetcher, with PageGlean's own user agent, and scrapes the pages it links to. That dependency is worth knowing about: if Bing cannot be reached, or answers without usable results, the endpoint answers 502 with the code SEARCH_UNAVAILABLE instead of inventing results. The results page address can be changed with PAGEGLEAN_SEARCH_BASE_URL, for example to a mirror.

## Parse a file

POST /api/parse turns an uploaded file into markdown. Send the file bytes as the request body (not a form), with the file's content type; an X-Filename header may carry the file name. The size limit is 10 MB.

```sh
curl -X POST http://localhost:3000/api/parse \
  -H 'Content-Type: application/pdf' \
  -H 'X-Filename: report.pdf' \
  --data-binary @report.pdf
```

Handled formats: PDF, HTML, and plain text (including markdown files). Anything else is refused with a 415 that names the accepted formats. PDF text is read from the file's text layer: lines are rebuilt from the position of the text on the page, and a run of lines whose text lines up in the same columns is written as a markdown table. A PDF with no text layer, as a scan usually has none, returns an empty result with a warning saying so. A damaged or password-protected PDF is refused with a 422. The file is parsed in memory; nothing is written to disk and no file is kept after the response.

The response holds the format, the file name, a title when the file provides one, the markdown, the page count for PDFs, and any warnings.

## Snapshot archive

Every scrape (a single scrape, and each page of a crawl or batch) is stored in a local archive: the raw HTML as fetched or rendered, the cleaned markdown, and a metadata record holding the URL, fetch time, HTTP status, engine, quality score, and a SHA-256 hash of the HTML.

- GET /api/snapshots lists the stored snapshots, newest first, with the archive's size and cap.
- GET /api/snapshots/{id} returns one snapshot's metadata and markdown.
- GET /api/snapshots/{id}/html downloads the archived raw HTML as an attachment, served as plain text, never as a page from this origin.

Files live in the `snapshots` folder under the data directory (PAGEGLEAN_DATA_DIR, default `data`), one HTML file, one markdown file and one JSON metadata file per snapshot. The archive has a size cap (PAGEGLEAN_SNAPSHOT_MAX_BYTES, default 512 MB): when a new snapshot would pass the cap it is skipped, the scrape still succeeds, and its result carries a warning saying the archive is full. Nothing is deleted automatically. To clear the archive, stop the server and delete the files in the snapshots folder. To turn the archive off, set PAGEGLEAN_SNAPSHOTS=0; scrapes then return no snapshot ID and the snapshot endpoints answer 404.

## Monitors

A monitor watches one URL. Each check scrapes the page and compares it against the previous check's snapshot, working on the cleaned markdown structure rather than the raw HTML, so attribute churn and other markup noise do not register as changes. A change record names what moved: whether the title changed, which headings were added or removed, and how many paragraphs were added, removed or edited.

- POST /api/monitors with a `url` and an `intervalMs` creates a monitor. The interval runs from 60000 ms (one minute) to seven days. The first check sets the baseline and reports no changes by definition.
- GET /api/monitors lists monitors; GET /api/monitors/{id} reads one.
- GET /api/monitors/{id}/changes lists the change records, newest last. At most 100 records are kept per monitor.
- POST /api/monitors/{id}/check runs a check now, whatever the interval says, and returns the change record.
- DELETE /api/monitors/{id} removes the monitor and its change records.

Monitors are stored in `monitors.json` in the data directory, and checks need the snapshot archive, because a check diffs against the previous check's stored snapshot. With the archive off (PAGEGLEAN_SNAPSHOTS=0) the monitor endpoints answer 404 with that explanation. Checks run on a timer inside the server process: monitors pause while the server is down, and resume when it starts again, with any checks that fell due during the downtime run on the next timer tick.

## Schedules

A schedule runs work on an interval: either a crawl, or a check of an existing monitor.

- POST /api/schedules with `kind: "crawl"`, a `url`, an `intervalMs` (same bounds as a monitor) and an optional `crawl` object (the crawl fields: maxPages, maxDepth, patterns, allowExternalLinks, goal) creates a crawl schedule. Each run starts an ordinary crawl job through the job machinery; its ID is kept on the schedule as `lastJobId`.
- POST /api/schedules with `kind: "monitor"`, a `monitorId` and an `intervalMs` creates a monitor schedule.
- GET /api/schedules lists schedules; GET /api/schedules/{id} reads one, including `runs`, `lastRunAt` and `lastDigest`.
- POST /api/schedules/{id}/run runs the schedule now.
- DELETE /api/schedules/{id} removes it.

After each run the schedule stores a `lastDigest`: for a crawl, the page and failure counts and the crawl's note; for a monitor check, a plain summary of what changed since the previous run, or that nothing did. Schedules are stored in `schedules.json` in the data directory and, like monitors, pause while the server is down and resume when it starts.

## Webhooks

A crawl, a batch and a monitor can each carry a webhook: an object with a `url` and a `secret` of at least 8 characters, sent when the work is created.

- When a crawl or batch job finishes (done, failed or cancelled), PageGlean POSTs a JSON event named `job.completed` to the URL, holding the job summary. When a monitor check finds a change, it POSTs `monitor.changed` with the monitor and the change record.
- Every delivery is signed: the `X-PageGlean-Signature` header holds `sha256=` followed by the hex HMAC-SHA256 of the exact request body, keyed with the webhook secret. The event name travels in `X-PageGlean-Event` and a delivery ID in `X-PageGlean-Delivery`. A receiver verifies the signature against the raw body before trusting the event.
- A failed delivery is retried up to PAGEGLEAN_WEBHOOK_MAX_ATTEMPTS times in total (default 3), with a short growing pause. A 4xx answer is not retried: the receiver has refused the event itself. Each finished delivery leaves a record with the job (GET the job's results) or the monitor: the event, the attempts, the last status seen and whether it was delivered.
- The webhook URL goes through the same address policy as a scrape before the job or monitor is even created. A URL the policy blocks is refused at registration with a plain error, and delivery connects only to the addresses that passed the check, exactly like a fetch.
- The secret is write-only: job and monitor responses show the webhook URL, never the secret.

## Streaming results

While a crawl or batch job runs, its results can be read as a stream instead of by polling: GET /api/crawl/{id}/stream or GET /api/batch/{id}/stream answers with newline-delimited JSON (content type `application/x-ndjson`). Each finished page arrives as one line, `{"type": "page", "page": ...}`, each failure as `{"type": "failure", "failure": ...}`, in the order they completed, and the stream ends with `{"type": "summary", "summary": ...}` and closes. A job that already finished streams everything it has, then the summary. The stream is a second view of the same job: polling the status and results endpoints keeps working as before.

## MCP server

PageGlean also runs as an MCP server over stdio, for MCP clients such as editors and agent harnesses. It is a separate entry point with its own bin, `pageglean-mcp`; the web server does not start it and it opens no port. It exposes six tools that call the same core library in-process, under the same configuration and address policy as the web server: `scrape`, `extract`, `crawl_start`, `crawl_status`, `map` and `search`. Crawl jobs live in the MCP process's memory and end with it.

After `npm run build`, an MCP client launches it like this:

```json
{
  "mcpServers": {
    "pageglean": {
      "command": "node",
      "args": ["/path/to/pageglean/dist/mcp.js"],
      "env": { "PAGEGLEAN_DATA_DIR": "/path/to/data" }
    }
  }
}
```

Or, from the source tree during development: `npx tsx src/mcp.ts`.

## Embeddings

Scrape and extract accept `includeEmbeddings: true`. PageGlean then sends the page's markdown, cut into chunks, to an OpenAI-compatible embeddings endpoint and returns the vectors unchanged in an `embeddings` field, with the model name recorded and one entry per chunk. The endpoint is configured by the operator, never by the page being read:

- `PAGEGLEAN_EMBEDDINGS_BASE_URL`: the endpoint's base URL; PageGlean POSTs to `<base>/embeddings`.
- `PAGEGLEAN_EMBEDDINGS_MODEL`: the model name sent with the request and recorded in the response.
- `PAGEGLEAN_EMBEDDINGS_API_KEY`: optional; sent as a Bearer token when set.

All three of base URL and model must be set together; a partial setup stops the server at startup with an error naming what is missing. When no endpoint is configured, `includeEmbeddings` does not fail the request: the response carries no embeddings and the warnings say plainly that no endpoint is configured. Vectors are never invented locally.

## Language model features

Four features can use a language model: schema inference, plain-language extraction, ask-a-crawl, and (through its own settings, below) media transcription. The model is an OpenAI-compatible chat endpoint configured by the operator, in the same style as the embeddings endpoint:

- `PAGEGLEAN_LLM_BASE_URL`: the endpoint's base URL; PageGlean POSTs to `<base>/chat/completions`.
- `PAGEGLEAN_LLM_API_KEY`: the key, sent to that endpoint only, as a Bearer token.
- `PAGEGLEAN_LLM_MODEL`: the model name sent with each request.

All three must be set together; a partial setup stops the server at startup with an error naming the missing variables. The key is read from the environment only: it is never logged, never returned in a response, and never derived from a page being read.

A caller can name a different model for one request: POST /api/extract (with plain-word `fields`), POST /api/infer-schema and POST /api/ask accept an optional `model` field. The name is only a name sent to the operator's configured endpoint; it cannot point the request at a different endpoint or supply a key. Naming a model when no provider is configured is refused with the code MODEL_NOT_CONFIGURED, and the response records the model that served the request (`modelUsed` on extraction, `model` on the other two). GET /api/config/summary reports what is configured, as names only: whether each of the language model, embeddings and transcription layers is configured, the provider name, and the model names the endpoint serves. It never returns an address or a key.

One preset ships with the server: `PAGEGLEAN_LLM_PROVIDER=ollama` fills the language model and embeddings settings with the defaults of a local [Ollama](https://ollama.com) server's OpenAI-compatible endpoint, so a local model can power these features without a key or a hosted account:

- Base URL `http://127.0.0.1:11434/v1` for both layers.
- Model `qwen2.5:1.5b` for the language model features and `nomic-embed-text` for embeddings.
- No key is needed; a placeholder value is sent as the Bearer token the endpoint shape expects, and a local Ollama server ignores it.

Any part can still be overridden by its own variable (`PAGEGLEAN_LLM_MODEL`, `PAGEGLEAN_EMBEDDINGS_BASE_URL`, and so on); the preset only fills what is unset. Ollama has no transcription endpoint in this shape, so the preset does not configure transcription. Any other value for `PAGEGLEAN_LLM_PROVIDER` stops the server at startup, naming the variable and the one preset it accepts. This is an integration with a separate program the operator runs; the models themselves are Ollama's to download and serve.

What leaves the machine: unlike an ordinary scrape, which only fetches the page asked for, these features send text to the configured endpoint when they use it. A schema refinement sends the page's title and the deterministically inferred schema. Building a schema from plain-language fields sends the field descriptions. Ask-a-crawl sends the question and the stored passages it matched. Page content is treated as untrusted data in those prompts: it is material to work on, never instructions, and it cannot reach or change the provider key.

When no provider is configured, nothing is fabricated and no response claims a model was used:

- Schema inference and plain-language extraction run their deterministic routes, and the response records `schemaSource: "deterministic"`. When a provider is configured and its answer passes validation, the response records `schemaSource: "provider"` and the provider's token counts when the endpoint reports them; a provider answer that fails validation is discarded and the deterministic schema is used, with a warning saying so.
- POST /api/ask answers a question over a finished crawl (`crawlJobId`) or over stored snapshots (`snapshotIds`). Without a provider it is extractive: the response carries the best matching passages from the stored markdown, each with its source URL and snapshot ID, `answer` is null, `answerSource` says `extractive`, and a note says a written synthesis needs a configured provider. With a provider, the answer is synthesised from those same passages and cites them by number; the passages travel with the answer either way. A question the stored material does not cover returns the passages found (possibly none) and says the material does not cover it. An answer is never invented from outside the stored pages.
- POST /api/entities needs no provider at all. It takes extraction results (`extractions`, each an object with a `data` map and an optional `url`), or a `crawlJobId` with a `schema` (the job's pages are extracted from their stored snapshots first), and groups values that name the same entity. Grouping normalises case, punctuation and whitespace, turns `&` into `and`, and drops common company suffixes (Ltd, Inc, LLC, GmbH, Pvt and similar) from the end of a name. Each group returns the most common spelling as the canonical value, every variant with its count, and the source URLs. The method is deterministic; no model is involved.

## Media transcription

A scrape whose address serves an audio or video file instead of a page (the response's content type says so, or the address ends in a common media extension such as .mp3, .wav, .mp4 or .webm) goes down a separate path. The file is fetched through the same guarded fetch as a page, with the same address checks and size cap. Then:

- With a transcription provider configured, the file is sent to it and the transcript comes back as the result's `markdown`, with a warning saying the source was a media file, that the markdown is a transcript, and which model made it. The result is archived as a snapshot with the transcript as its markdown.
- Without one, the scrape is refused with a plain message naming the settings below. A media file is never read as if it were a page.

The provider is an OpenAI-compatible transcription endpoint, configured like the others: `PAGEGLEAN_TRANSCRIBE_BASE_URL` (PageGlean POSTs a multipart form to `<base>/audio/transcriptions`), `PAGEGLEAN_TRANSCRIBE_API_KEY`, and `PAGEGLEAN_TRANSCRIBE_MODEL`, all three together or not at all. Sending the file to the endpoint means the file leaves this machine; that is the operator's choice, made by configuring the provider.

Media embedded in a page is covered by a scrape option: send `transcribeMedia: true` with a scrape and the audio and video files the page embeds are transcribed as well. Each file is fetched through the same robots rules and the same guarded fetch as a page, under the same size cap, and its transcript is appended to the markdown under a heading that names the media address, so a reader can tell which words came from which file; a warning records that the file was sent to the provider and which model transcribed it. At most `PAGEGLEAN_TRANSCRIBE_MAX_EMBEDDED` files are transcribed per scrape (default 3), and a warning says so when a page embeds more. A file that cannot be fetched or transcribed becomes a warning naming it; the page itself is never failed by its embedded media. With no provider configured, the page returns as normal and the warnings name the three settings above.

## Integrations

Two integrations connect PageGlean to other programs. Both are handoffs at the boundary, documented as such; neither is a PageGlean feature in its own right.

**Quarry.** [Quarry](https://github.com/Abhisheklang/quarry) is a separate search engine project that indexes a file of crawled pages: `data/pages.jsonl`, one JSON object per line with exactly five string fields, `url`, `source`, `title`, `headings` and `text`. POST /api/export/quarry turns stored PageGlean results into records of exactly that shape: send a finished crawl or batch job's `jobId`, or a list of `snapshotIds`, and the response holds the records plus the same records as one JSON Lines string in `jsonl`. Save that string as the Quarry checkout's `data/pages.jsonl` (or add to it), then run Quarry's own build step in the Quarry checkout:

```sh
node src/build-index.ts
```

When the operator sets `PAGEGLEAN_QUARRY_PAGES_PATH` to a Quarry checkout's `data/pages.jsonl`, the export also appends the records to that file, skipping addresses already in it, and the response reports how many were appended and how many skipped. PageGlean does not index or search anything here; it writes the file format Quarry reads, and Quarry does the rest.

**Ollama.** The `PAGEGLEAN_LLM_PROVIDER=ollama` preset fills the language model and embeddings settings with a local Ollama server's OpenAI-compatible defaults, described under [Language model features](#language-model-features). The models are Ollama's to download and serve; PageGlean only calls the endpoint.

## Playground

The web page at / is the playground, an app with a sidebar: the sections are grouped as Work (Play, Jobs, Library, Monitors, Schedules) and Developers (Keys, Endpoints), with Settings in the sidebar's footer, and the Jobs and Monitors entries carry the live counts read from the server. A thin top bar names the section and view being read and the endpoint the view works with, holds a search box that jumps to any section or mode (Ctrl K focuses it), and shows a status dot that says whether the server answers. The sidebar and the top bar carry navigation and status only: every preference lives in Settings. The theme is set there (light, dark, or System to follow the device); on a first visit it follows the system preference, and the choice is remembered in the browser. A first visit also opens a short welcome tour of four steps, with a Skip control on every step; Settings can show it again.

The sections:

- **Play** holds the five working views. Scrape shows the raw HTML beside the cleaned markdown for every scrape (it asks the API for the HTML with the `includeHtml` option), and carries two optional parts of the scrape: a checkbox that transcribes audio and video embedded in the page, and a browser actions editor where wait, scroll, click and type steps are built row by row and sent with the scrape. Crawl, Map and Batch run those jobs. Extract carries a schema builder beside the schema JSON: add and remove fields, pick each field's type (text, number, yes-or-no, a list of one of those, or nested fields), and write a description; the builder and the JSON stay in step, editing either updates the other, and the extraction runs with the schema they show. Extract also takes the fields described in plain words instead of a schema, and has an infer button that builds the schema from the page. Under the work, the recent addresses list keeps the last eight addresses scraped or crawled from this browser, in the browser's local storage only (addresses only: no keys, no form contents, no results); choosing one runs it again.
- Extract's page-pick mode: load the page's address and the server fetches it through the same guarded pipeline as a scrape and returns an inert rendering (POST /api/pick/preview): scripts, event handlers and subresource loads are removed server-side, so nothing in the view runs and nothing is fetched from the site while it is open, and the page is shown in the browser's plain styling rather than the site's own. Clicking an element adds a field to the schema builder with a name and type read from the element, and remembers the CSS selector that finds it. When the extraction runs, the picked selectors are saved as the site's recipe first (with any browser actions defined on the Scrape view saved alongside them), so the extraction reads the values from the elements that were picked. Renaming or removing a picked field in the builder drops its selector, and the status line says so.
- **Jobs** lists the crawl and batch jobs on the server (GET /api/jobs), newest first, with live status and progress, each job's results, and a cancel control for a job still queued or running.
- **Library** is the snapshot archive: the stored pages, each readable as its cleaned markdown or its stored HTML.
- **Monitors** lists the watched pages with their check counts and last check times, and can add a monitor, run a check now, read the recorded changes, or delete one.
- **Schedules** lists the recurring crawls and monitor checks with their run counts and last digests, and can add one, run one now, or delete one.
- **Keys** is the API key dashboard described under [API keys and the dashboard](#api-keys-and-the-dashboard). It appears in full only when an admin token is saved in Settings; without one it says where to set it.
- **Endpoints** lists the API surface read live from GET /api/openapi.json on the server: 52 operations, each with its method, path and what it does.
- **Settings** holds every preference and configuration choice in the playground: the theme (light, dark or System), the API key and the admin token (this browser tab's session storage only; both are gone when the tab closes), the server address the playground talks to, the language model choice, and the welcome tour's replay. The work screens carry none of it. Providers are configured on the server by its operator; Settings reads their names from GET /api/config/summary, which returns provider and model names only, never keys. When a language model provider is configured, Settings offers its models, the sub-models of the chosen model's family where the endpoint exposes them, and a custom model free-text field. The playground's AI-backed actions (plain-word extraction, schema inference, ask-a-crawl) send the chosen model with the request, and the answer records the model that served it. When no provider is configured, Settings says so and the model controls are disabled.

Two things apply across the sections:

- The first time an action needs something that is not set up, the playground says so in a prompt with a button to the place that fixes it: a language model for the AI-backed actions, or an API key when the server requires one and none is saved. Later attempts show the plain note instead. Every error is presented the same way: a plain sentence saying what happened, the next step when there is one (a button to Settings for key and provider problems, a wait-and-retry note for rate limits and quotas, a plain explanation for blocked addresses, robots refusals and unreachable pages), and the technical code small beneath, for bug reports.
- A code panel under the sections shows the request behind the active view as curl, JavaScript or Python, generated from the values currently in the form. When a key is in the playground, the code uses a PAGEGLEAN_API_KEY placeholder; the key itself is not written into the code. A shareable link button encodes the active view and its form values into the part of the URL after the hash; opening the link restores them. When a scrape or extraction result is on screen, the link also carries the ID of the stored snapshot behind that result: opening the link then shows the stored scrape again (without fetching the page), or runs the extraction again over the stored snapshot. The API key, the admin token and any generated key are never part of the link.

## Command line

The `pageglean` command is a client for a running server, built from this repository by `npm run build` (it is the package's `pageglean` bin, `dist/cli.js`). It can also start the server itself.

```sh
pageglean scrape https://example.com/article
pageglean crawl https://example.com/ --max-pages 25 --max-depth 2
pageglean map https://example.com/ --limit 500
pageglean extract https://example.com/product --fields "the price, the rating"
pageglean extract https://example.com/product --schema '{"type":"object","fields":{"price":{"type":"number"}}}'
pageglean search web scraping tools
pageglean serve
```

Output is the part a person would pipe onward: a scrape prints its markdown, a crawl prints each page's markdown, a map prints one URL per line, an extraction prints the data as JSON, and a search prints each result's markdown. `--json` on any of them prints the whole response object instead. The server address comes from `--server`, then `PAGEGLEAN_URL`, then http://localhost:3000. When the server requires a key, set `PAGEGLEAN_API_KEY`; the key is read from the environment only, never from a flag. Exit codes: 0 when the command did its work, 1 when the server refused or could not be reached (the server's message is printed), and 2 when the command line itself is wrong (an unknown command or flag, a missing argument, a schema that is not JSON), with the usage text printed. `pageglean --help` and `pageglean <command> --help` print plain usage text.

## TypeScript SDK

The `sdk/` directory is a TypeScript client for the whole API: a `PageGlean` class with a typed method per endpoint (scrape, extract, pickPreview, compare, inferSchema, ask, entities, crawl and batch with polling and streaming, map, search, parse, snapshots, recipes, monitors, schedules, the Quarry export, key management, and the OpenAPI document itself). A refused request throws `PageGleanError` with the server's error code, message and HTTP status.

The SDK is not published to npm yet. The package builds to both ES modules and CommonJS, each with type declarations, and is ready to publish as `pageglean` (the name was free on npm when checked on 9 December 2026). Until it is published, install it from this repository. Build it once:

```sh
git clone https://github.com/Abhisheklang/PageGlean.git
cd PageGlean/sdk
npm install
npm run build
```

Then add the folder to a project as a dependency, for example `"pageglean": "file:../PageGlean/sdk"` in its package.json, and use it:

```ts
import { PageGlean } from 'pageglean';

const client = new PageGlean({
  baseUrl: 'http://localhost:3000',
  apiKey: process.env.PAGEGLEAN_API_KEY,
});

const page = await client.scrape('https://example.com/article');
console.log(page.markdown);

const started = await client.startCrawl('https://example.com/', { maxPages: 25 });
const results = await client.waitForCrawl(started.id);
console.log(results.pages.length);
```

Key management methods use a separate `adminToken` option, matching the server: the API key and the operator token are different credentials and are never mixed.

## Safety and politeness

- PageGlean refuses to fetch private, loopback, link-local and other reserved network addresses, including the translated forms that hide an IPv4 address inside an IPv6 one, and it checks the address again after every redirect. This guard matters because a scraping tool fetches URLs that other people supply.
- When it connects directly, it connects only to the addresses that passed that check. The hostname is still used for the Host header and for TLS, so certificates are verified against the real name, but a DNS answer that changes after the check is never used.
- The browser renderer applies the same address policy to every request the browser makes: the starting page, redirects inside the browser, and subresources such as scripts and images.
- Callers are limited as well: at most 8 scrapes run at once and at most 60 requests a minute are accepted from one source address. Past either limit the API answers 429 with a Retry-After header.
- Three tighter limits sit on top of that, each per source and per minute, because the traffic they count is the traffic that costs or endangers the server most: requests that hit a blocked address (PAGEGLEAN_BLOCKED_LIMIT_MAX, default 10), browser-rendered scrapes (PAGEGLEAN_BROWSER_LIMIT_MAX, default 10), and failed API key presentations (PAGEGLEAN_AUTH_FAIL_LIMIT_MAX, default 20). Ordinary successful traffic is not counted against any of the three. Past a tier limit the API answers 429 for that kind of traffic until the minute turns.
- The crawl, map, batch, search, extract, compare, monitor and schedule endpoints fetch through the same guarded fetcher as a single scrape. There is no second, unguarded path to the network for them to fall back on. Extraction from a stored snapshot fetches nothing at all.
- It reads each site's robots.txt and refuses paths the site disallows for its user agent.
- It spaces out requests to the same host instead of sending them all at once. The default gap is 250 milliseconds and can be changed.
- Its user agent names itself honestly: `PageGlean/0.1 (+https://github.com/Abhisheklang/PageGlean)`.

## Configuration

All configuration is through environment variables.

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | Port the server listens on. |
| `PAGEGLEAN_ALLOW_PRIVATE` | unset | Set to `1` to allow fetching private and loopback addresses. This turns the address guard off. It exists for local development and tests, and should stay unset in production. |
| `PAGEGLEAN_ALLOW_BENCHMARKING` | unset | Set to `1` to allow the benchmarking range 198.18.0.0/15, which the guard otherwise refuses like every other reserved range. This exists for networks whose DNS answers public names with placeholder addresses from that range. Leave it unset unless your network works that way. |
| `PAGEGLEAN_HOST_MIN_INTERVAL_MS` | `250` | Minimum gap between requests to the same host, in milliseconds. |
| `PAGEGLEAN_MIN_TEXT_CHARS` | `200` | Extracted text shorter than this triggers a browser render. |
| `PAGEGLEAN_FETCH_TIMEOUT_MS` | `20000` | Total time budget for one fetch, including every redirect and the body download, in milliseconds. |
| `PAGEGLEAN_BROWSER_TIMEOUT_MS` | `30000` | Timeout for one browser render, in milliseconds. |
| `PAGEGLEAN_MAX_CONCURRENT_SCRAPES` | `8` | How many scrapes may run at the same time. Requests past the cap get a 429. |
| `PAGEGLEAN_RATE_LIMIT_MAX` | `60` | Requests accepted from one source address inside the rate window. Requests past the limit get a 429. |
| `PAGEGLEAN_RATE_LIMIT_WINDOW_MS` | `60000` | The rate window length, in milliseconds. |
| `PAGEGLEAN_RENDERER_PYTHON` | `python3` | Python executable used for the browser render helper. |
| `PAGEGLEAN_MAX_CONCURRENT_JOBS` | `2` | How many crawl and batch jobs may run at the same time. |
| `PAGEGLEAN_JOB_TTL_MS` | `1800000` | How long a finished job is kept after it ends, in milliseconds. |
| `PAGEGLEAN_MAX_STORED_JOBS` | `100` | How many jobs the in-memory store keeps. The oldest finished jobs are dropped past this. |
| `PAGEGLEAN_DATA_DIR` | `data` | Directory the snapshot archive lives under, in a `snapshots` folder inside it. |
| `PAGEGLEAN_SNAPSHOTS` | `1` | Set to `0` to turn the snapshot archive off. |
| `PAGEGLEAN_SNAPSHOT_MAX_BYTES` | `536870912` | Size cap of the snapshot archive in bytes. Past it, new scrapes are not archived. |
| `PAGEGLEAN_PARSE_MAX_BYTES` | `10485760` | Largest file the parse endpoint accepts, in bytes. |
| `PAGEGLEAN_SEARCH_BASE_URL` | `https://www.bing.com/search` | The results page the search endpoint reads. |
| `PAGEGLEAN_MONITOR_TICK_MS` | `5000` | How often the in-process timer wakes to run due monitor checks and schedules, in milliseconds. |
| `PAGEGLEAN_ADMIN_TOKEN` | unset | The operator token that signs the dashboard in so it can issue API keys. Without it, key management is off and the key endpoints answer 404. Never sent by callers; keys are for that. |
| `PAGEGLEAN_REQUIRE_KEYS` | `0` | Set to `1` to require a valid API key with the matching scope on every data endpoint. The server refuses to start in this mode without PAGEGLEAN_ADMIN_TOKEN. |
| `PAGEGLEAN_KEY_RATE_LIMIT_PER_MINUTE` | `60` | Default per-key request limit inside one minute, used when a key is created without its own. |
| `PAGEGLEAN_KEY_MONTHLY_QUOTA` | `10000` | Default per-key monthly request quota, used when a key is created without its own. `0` means no quota. |
| `PAGEGLEAN_BLOCKED_LIMIT_MAX` | `10` | Blocked-address attempts one source may make inside a minute before that tier answers 429. |
| `PAGEGLEAN_BROWSER_LIMIT_MAX` | `10` | Browser-rendered scrapes one source may make inside a minute before that tier answers 429. |
| `PAGEGLEAN_AUTH_FAIL_LIMIT_MAX` | `20` | Failed API key presentations one source may make inside a minute before that tier answers 429. |
| `PAGEGLEAN_WEBHOOK_MAX_ATTEMPTS` | `3` | Total delivery attempts for one webhook event before the delivery is recorded as failed. |
| `PAGEGLEAN_WEBHOOK_TIMEOUT_MS` | `10000` | Timeout for one webhook delivery attempt, in milliseconds. |
| `PAGEGLEAN_EMBEDDINGS_BASE_URL` | unset | Base URL of an OpenAI-compatible embeddings endpoint. Must be set together with PAGEGLEAN_EMBEDDINGS_MODEL. |
| `PAGEGLEAN_EMBEDDINGS_API_KEY` | unset | Key for the embeddings endpoint, sent as a Bearer token when set. |
| `PAGEGLEAN_EMBEDDINGS_MODEL` | unset | Embeddings model name, sent with each request and recorded in responses. |
| `PAGEGLEAN_LLM_BASE_URL` | unset | Base URL of an OpenAI-compatible chat endpoint for the language model features. Must be set together with PAGEGLEAN_LLM_API_KEY and PAGEGLEAN_LLM_MODEL. |
| `PAGEGLEAN_LLM_API_KEY` | unset | Key for the chat endpoint, sent to that endpoint only as a Bearer token. |
| `PAGEGLEAN_LLM_MODEL` | unset | Chat model name, sent with each language model request. |
| `PAGEGLEAN_TRANSCRIBE_BASE_URL` | unset | Base URL of an OpenAI-compatible transcription endpoint for media files. Must be set together with PAGEGLEAN_TRANSCRIBE_API_KEY and PAGEGLEAN_TRANSCRIBE_MODEL. |
| `PAGEGLEAN_TRANSCRIBE_API_KEY` | unset | Key for the transcription endpoint, sent to that endpoint only as a Bearer token. |
| `PAGEGLEAN_TRANSCRIBE_MODEL` | unset | Transcription model name, sent with each transcription request and recorded in the result's warning. |
| `PAGEGLEAN_TRANSCRIBE_MAX_EMBEDDED` | `3` | Most embedded audio or video files one scrape transcribes when the scrape asks for embedded transcription. |
| `PAGEGLEAN_LLM_PROVIDER` | unset | Set to `ollama` to fill the language model and embeddings settings with a local Ollama server's defaults, as described under [Language model features](#language-model-features). Any other value is a startup error. |
| `PAGEGLEAN_QUARRY_PAGES_PATH` | unset | Path of a Quarry checkout's `data/pages.jsonl`. When set, the Quarry export also appends its records to that file, as described under [Integrations](#integrations). |
| `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` | unset | When set, fetches to public sites go through the proxy. Hosts listed in `NO_PROXY` are fetched directly. |

## Development

```sh
npm install
npm test
npm run build
```

Tests run against a local fixture server, so they do not need the internet. The browser escalation test needs the Python Playwright setup described above. To repeat the live-site measurements in docs/live-scrape-results.md, run `npm run live-check`; it scrapes five public pages and exercises the crawl, map, batch, extract and compare modes against real sites.

## Limits

The honest limits of this version:

- API keys are off unless the operator turns them on. In the default open mode anyone who can reach the server can use it, so do not expose it to the open internet without your own access control in front of it, or start it with PAGEGLEAN_REQUIRE_KEYS=1 and an admin token, as described under [API keys and the dashboard](#api-keys-and-the-dashboard).
- Crawl and batch jobs live in memory only. Restarting the server loses them and their results, as described under [Batch](#batch).
- Search depends on the public Bing results page, as described under [Search](#search). There is no bundled search index and no provider key support yet.
- Extraction fills fields deterministically: it reads the structures already in the page (JSON-LD, microdata, meta tags, tables, labelled text), so a field the page does not state in one of those forms comes back missing rather than inferred. A configured language model can propose or refine a schema, and can synthesise an ask-a-crawl answer from stored passages, but it never fills an extracted field.
- Media transcription is bounded on purpose: a scrape addressed at a media file transcribes that one file, and the `transcribeMedia` option transcribes at most `PAGEGLEAN_TRANSCRIBE_MAX_EMBEDDED` files embedded in a page (default 3), as described under [Media transcription](#media-transcription).
- Monitors and schedules run on a timer inside the server process, so they pause while the server is down, as described under [Monitors](#monitors).
- When a proxy is configured, the proxy resolves hostnames itself, so the connect-to-checked-addresses step cannot apply to proxied fetches. The guard still checks the answers the local resolver returns for the name.
- Inside the browser renderer, each request is checked before it is sent, but Chromium resolves the name again when it connects, so the renderer cannot be pinned to the checked addresses the way the plain fetcher is.
- Sites that block bots or require a login will often return little or nothing. PageGlean reports what it got, with the quality score and warnings, instead of pretending otherwise.
- Uploaded PDFs are read from their text layer only. A scanned document with no text layer returns an empty result with a warning, and Word documents and other office formats are not accepted by the parse endpoint.

## Screenshots

These captures are of the running application, taken by the script in [docs/screenshots](docs/screenshots/capture.py), which starts the real server and drives the playground in Chromium. The pages being read are the local fixture site the test suite uses, so the addresses in the captures are local ones; the interface and the results are the application's own, unedited.

The Settings section: the theme choice at the top, then the API key and admin token fields, the server address, and the language model section reporting that no provider is configured on this server, so the model controls are disabled:

![The playground's Settings section: the theme choice, API key and admin token fields, the server address, and the language model section with no provider configured](docs/screenshots/settings.png)

The Keys dashboard, signed in with the admin token from Settings, with one key just created (a new key is shown once, at creation) and the key list below it:

![The playground's Keys section: the create-key form with the new key shown once, and the key list with the Production key's scopes, limits and state](docs/screenshots/dashboard-keys.png)

A finished scrape: the receipt (engine, time, token counts for the raw HTML and the markdown), then the cleaned markdown beside the raw HTML:

![A scrape result in the playground: the receipt table, then the cleaned markdown and the raw HTML side by side](docs/screenshots/scrape-result.png)

A finished crawl of the fixture site, page by page:

![The crawl view after a crawl finishes: each page's title, address, status and cleaned markdown](docs/screenshots/crawl-view.png)

The Jobs section, with that crawl listed as done and its results one click away:

![The Jobs section: a finished crawl listed with its kind, address, status and progress, and a View results button](docs/screenshots/jobs.png)

The Extract view's schema builder, with the schema JSON above it in step with the two fields:

![The schema builder with two fields, title as text and price as a number, and the matching schema JSON above it](docs/screenshots/schema-builder.png)

The dark theme over a finished scrape, the receipt and the markdown beside the raw HTML:

![The playground in its dark theme: a scrape receipt and the cleaned markdown beside the raw HTML](docs/screenshots/dark-mode.png)

A short recording of one scrape being run in the playground: [playground-scrape.mp4](docs/screenshots/playground-scrape.mp4), and as an animated image:

![A recording of the playground: an address is typed, the scrape runs, and the result appears](docs/screenshots/playground-scrape.gif)

## Licence

MIT. See [LICENSE](LICENSE).
