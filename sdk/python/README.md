# pageglean (Python)

Python client for a PageGlean server. It wraps the PageGlean API: scrape, extract, compare, infer a schema, ask, entities, crawl and batch jobs with polling, pause and resume, the crawl script export, map, search, parse and parse_remote, speech, browser capture and profiles, snapshots, recipes, monitors, schedules, the Quarry export, key management, the prefix reading route and the Prometheus metrics text. Responses are plain dicts and lists, and a refused request raises `PageGleanError` with the server's status, code and message.

The package has no dependencies. It uses only the Python standard library and runs on Python 3.9 or later.

## Install

The package is not published to PyPI yet. Install it from this repository:

```sh
pip install ./sdk/python
```

## Use

```python
import os
from pageglean import PageGlean

client = PageGlean(
    base_url="http://localhost:3000",
    api_key=os.environ.get("PAGEGLEAN_API_KEY"),
)

page = client.scrape("https://example.com/article")
print(page["title"], page["markdown"])

started = client.start_crawl("https://example.com/", maxPages=25)
results = client.wait_for_crawl(started["id"])
print(len(results["pages"]))
```

Request fields use the API's own names (`maxPages`, `intervalMs`, and so on), so the OpenAPI document at `GET /api/openapi.json` is the field reference for every method.

Two credentials exist, kept separate as they are on the server:

- `api_key`: a `pg-` API key for the data endpoints, sent as `Authorization: Bearer <key>`.
- `admin_token`: the operator token, used only by the key management methods (`create_key`, `list_keys`, `key_usage`, `revoke_key`, `rotate_key`).

`client.speech(text, ...)` returns a dict with the audio bytes, content type, model and voice; when no speech endpoint is configured on the server it raises `PageGleanError` with code `SPEECH_NOT_CONFIGURED` and status 501. `client.crawl_script(job_id)` returns the standalone scraper script for a crawl job as text.

## Presets and token accounting

`client.scrape_with_preset(url, "agent")` sends one of the four named presets (`reader`, `index`, `research`, `agent`); `SCRAPE_PRESETS` lists what each one fills in. Options set alongside the preset win over the preset's values.

`summarize_usage(results, price_per_thousand_tokens=None)` adds up the token numbers results already carry: estimated markdown tokens, raw HTML estimates, and provider-reported language model tokens. A cost figure appears only when a price is supplied, as an estimate at that price.

```python
from pageglean import summarize_usage

print(summarize_usage(page))
print(summarize_usage(results, price_per_thousand_tokens=0.002))
```

## Errors

```python
from pageglean import PageGleanError

try:
    client.scrape("not a url")
except PageGleanError as error:
    print(error.status, error.code, error.message)
```

## Development

```sh
python3 -m unittest discover -s tests -v
```

The tests run against a local stub server and need no network.
