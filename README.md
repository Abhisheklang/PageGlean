# PageGlean

PageGlean is a web scraping tool that turns web pages into clean markdown and structured data for people building with LLMs.

You give it a URL. It fetches the page, removes navigation, footers, cookie banners and other boilerplate, and returns the main content as markdown, together with the page title, description, links, and a receipt that shows how many tokens the markdown uses compared with the raw HTML. Pages that need JavaScript are rendered in a headless browser when the first fetch comes back with too little text.

Beyond one page, PageGlean can crawl a site, map a site's URLs without scraping them, scrape a list of URLs as one batch job, search the web and return the full content of the hits, and turn uploaded PDF, HTML and text files into markdown. It can also pull structured fields out of a page against a schema you supply, compare the same fields across several sites, watch a page for changes, and run crawls and checks on a schedule. Every scrape is kept in a local snapshot archive, so an old result can be read back without fetching the page again.

PageGlean runs as a web app with an HTTP API. You can self-host it with Docker, or run it directly with Node.

## Contents

- [Run with Docker](#run-with-docker)
- [Run with Node](#run-with-node)
- [Use the API](#use-the-api)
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

The body must be a JSON object with only the url field, at most 32 KB. Bodies with extra fields are refused with a 400. Errors are JSON too, with a code, a message written for the person calling, and a request ID that matches the X-Request-Id response header.

The web page at / does the same thing in a browser, with tabs for scrape, crawl, map, batch and extract: paste a URL and read the markdown and the receipt.

The other endpoints share the same error shape and the same safety rules. Their request bodies are capped at 256 KB.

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

Three options change what a scrape does:

- `actions`: a short list of things to do in the browser before the page is read: wait (at most 10 seconds), scroll by a number of pixels, click an element by CSS selector, or type text into an element by selector. At most 10 actions. Actions run only in the browser renderer, under the same address policy as every other browser request; there is no way to run a script or download a file through them. A scrape that names actions is always read in the browser. An action that fails is named in `actionResults` and in `warnings`, never skipped silently.
- `includeScreenshot`: when true, the response carries `screenshot`, a base64 PNG of the rendered page's visible area. Screenshots larger than 2 MB are left out, with a warning saying so.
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

Extraction is deterministic. No language model is involved. The engine looks, in order, at the page's JSON-LD blocks, its microdata, its OpenGraph and other meta tags, its tables, and finally its visible text, matching field names and descriptions against headings, definition lists, table rows and labelled values. The response holds:

- `data`: the extracted object. A field that could not be found is null, never a guess.
- `fieldSources`: where each found field came from: `json-ld`, `microdata`, `meta`, `table`, `text`, or `recipe` (see [Recipes](#recipes)).
- `missing`: the fields that were not found.
- `qualityScore`: the quality score of the underlying page.
- `snapshotId`: the snapshot the scrape was stored as, so the same extraction can be run again later without fetching.

Two options:

- `verifyVisually: true` renders the page in the browser and checks that each extracted text or number value actually appears in the rendered page's visible text. The response gains a `verified` map of field to true or false. It verifies presence only: a value that appears anywhere on the page counts as present, whether or not it sits where the field says it should.
- `format: "citations"` adds a `sources` list, as on a scrape, and a `citations` map naming the source number behind each found field.

Extraction can also run on a stored snapshot instead of a live page: send `snapshotId` instead of `url`, or POST the schema to /api/snapshots/{id}/reextract. Snapshot extraction fetches nothing; the stored HTML is the whole input. (Visual verification is the one exception: it renders the snapshot's URL live, because there is no stored rendering to check against.)

## Recipes

A recipe is a set of CSS selectors, one per field, saved for a host. When a recipe exists for a page's host, extraction tries the recipe's selectors first; a value a selector produces is reported with the source `recipe`, and the response sets `recipeUsed`.

- POST /api/recipes with a `url` (or a `host`) and a `fields` map of field name to CSS selector saves a recipe. Selectors are checked for validity when saved.
- POST /api/recipes with a `derive` object naming a `snapshotId` and a `schema` derives a recipe from an extraction of that snapshot: the selectors the engine inferred for the fields it found become the recipe, for you to confirm.
- GET /api/recipes lists the saved recipes; GET /api/recipes/{host} reads one; DELETE /api/recipes/{host} removes it.

Recipes heal. When a recipe's selector stops producing a value for a field but the deterministic engine finds the field anyway, the recipe is updated in place: the broken selector is replaced with the one the engine inferred (when it inferred one), a `healedCount` on the recipe goes up, and the extraction response names the field in `recipeHealed`. Recipes are stored as one JSON file, `recipes.json`, in the data directory.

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

## Safety and politeness

- PageGlean refuses to fetch private, loopback, link-local and other reserved network addresses, including the translated forms that hide an IPv4 address inside an IPv6 one, and it checks the address again after every redirect. This guard matters because a scraping tool fetches URLs that other people supply.
- When it connects directly, it connects only to the addresses that passed that check. The hostname is still used for the Host header and for TLS, so certificates are verified against the real name, but a DNS answer that changes after the check is never used.
- The browser renderer applies the same address policy to every request the browser makes: the starting page, redirects inside the browser, and subresources such as scripts and images.
- Callers are limited as well: at most 8 scrapes run at once and at most 60 requests a minute are accepted from one source address. Past either limit the API answers 429 with a Retry-After header.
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

- No API keys or accounts yet. Anyone who can reach the server can use it, so do not expose it to the open internet without your own access control in front of it.
- Crawl and batch jobs live in memory only. Restarting the server loses them and their results, as described under [Batch](#batch).
- Search depends on the public Bing results page, as described under [Search](#search). There is no bundled search index and no provider key support yet.
- Extraction is deterministic only: it reads the structures already in the page (JSON-LD, microdata, meta tags, tables, labelled text) and does not use a language model, so a field the page does not state in one of those forms comes back missing rather than inferred.
- Monitors and schedules run on a timer inside the server process, so they pause while the server is down, as described under [Monitors](#monitors).
- When a proxy is configured, the proxy resolves hostnames itself, so the connect-to-checked-addresses step cannot apply to proxied fetches. The guard still checks the answers the local resolver returns for the name.
- Inside the browser renderer, each request is checked before it is sent, but Chromium resolves the name again when it connects, so the renderer cannot be pinned to the checked addresses the way the plain fetcher is.
- Sites that block bots or require a login will often return little or nothing. PageGlean reports what it got, with the quality score and warnings, instead of pretending otherwise.
- Uploaded PDFs are read from their text layer only. A scanned document with no text layer returns an empty result with a warning, and Word documents and other office formats are not accepted by the parse endpoint.

## Screenshots

Screenshots and a screen recording of the running app will be added here in a later phase, once the interface is past its first version. Nothing is shown here yet rather than showing a mockup.

## Licence

MIT. See [LICENSE](LICENSE).
