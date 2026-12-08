# PageGlean

PageGlean is a web scraping tool that turns web pages into clean markdown and structured data for people building with LLMs.

You give it a URL. It fetches the page, removes navigation, footers, cookie banners and other boilerplate, and returns the main content as markdown, together with the page title, description, links, and a receipt that shows how many tokens the markdown uses compared with the raw HTML. Pages that need JavaScript are rendered in a headless browser when the first fetch comes back with too little text.

PageGlean runs as a web app with an HTTP API. You can self-host it with Docker, or run it directly with Node.

## Contents

- [Run with Docker](#run-with-docker)
- [Run with Node](#run-with-node)
- [Use the API](#use-the-api)
- [What a scrape returns](#what-a-scrape-returns)
- [Safety and politeness](#safety-and-politeness)
- [Configuration](#configuration)
- [Development](#development)
- [Limits](#limits)
- [Screenshots](#screenshots)
- [Licence](#licence)

## Run with Docker

You need Docker with the Compose plugin.

```sh
docker compose up --build
```

Then open http://localhost:3000 in a browser, or call the API as shown below.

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

The web page at / does the same thing in a browser: paste a URL and read the markdown and the receipt.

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

## Safety and politeness

- PageGlean refuses to fetch private, loopback, link-local and other reserved network addresses, and it checks the address again after every redirect. This guard matters because a scraping tool fetches URLs that other people supply.
- It reads each site's robots.txt and refuses paths the site disallows for its user agent.
- It spaces out requests to the same host instead of sending them all at once. The default gap is 250 milliseconds and can be changed.
- Its user agent names itself honestly: `PageGlean/0.1 (+https://github.com/Abhisheklang/PageGlean)`.

## Configuration

All configuration is through environment variables.

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | Port the server listens on. |
| `PAGEGLEAN_ALLOW_PRIVATE` | unset | Set to `1` to allow fetching private and loopback addresses. This weakens the SSRF guard. It exists for local development and tests, and should stay unset in production. |
| `PAGEGLEAN_HOST_MIN_INTERVAL_MS` | `250` | Minimum gap between requests to the same host, in milliseconds. |
| `PAGEGLEAN_MIN_TEXT_CHARS` | `200` | Extracted text shorter than this triggers a browser render. |
| `PAGEGLEAN_FETCH_TIMEOUT_MS` | `20000` | Timeout for one HTTP fetch, in milliseconds. |
| `PAGEGLEAN_BROWSER_TIMEOUT_MS` | `30000` | Timeout for one browser render, in milliseconds. |
| `PAGEGLEAN_RENDERER_PYTHON` | `python3` | Python executable used for the browser render helper. |
| `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` | unset | When set, fetches to public sites go through the proxy. Hosts listed in `NO_PROXY` are fetched directly. |

## Development

```sh
npm install
npm test
npm run build
```

Tests run against a local fixture server, so they do not need the internet. The browser escalation test needs the Python Playwright setup described above. To repeat the live-site measurements in docs/live-scrape-results.md, run `npm run live-check`.

## Limits

Version 0.1 is a single-page scraper. The honest limits:

- No crawling, site mapping, search or batch jobs yet. Those are later versions.
- No API keys or accounts. Anyone who can reach the server can use it, so do not expose it to the open internet without your own access control in front of it.
- The address guard resolves a hostname and checks the answers, then the fetch resolves the name again. A hostname whose answers change between the two lookups (DNS rebinding) is not fully defended against in this version.
- The browser render checks the starting URL with the same guard, but a page that redirects inside the browser to a private address is not re-checked in this version.
- Sites that block bots or require a login will often return little or nothing. PageGlean reports what it got, with the quality score and warnings, instead of pretending otherwise.
- PDF and document URLs are not handled yet.

## Screenshots

Screenshots and a screen recording of the running app will be added here in a later phase, once the interface is past its first version. Nothing is shown here yet rather than showing a mockup.

## Licence

MIT. See [LICENSE](LICENSE).
