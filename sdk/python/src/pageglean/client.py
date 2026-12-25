"""Python client for a PageGlean server.

Standard library only. Every method is one API endpoint: the client
sends the request the server's OpenAPI document describes and returns
the parsed response as plain dicts and lists. A refused request
raises PageGleanError carrying the server's own error code, message
and HTTP status.

Two credentials, kept separate as they are on the server: api_key is
a pg- key for the data endpoints, sent as a Bearer token; admin_token
is the operator token, used only by the key management methods.
Neither is ever put in a URL.
"""

import json
import time
import urllib.error
import urllib.parse
import urllib.request

__all__ = ["PageGlean", "PageGleanError", "SCRAPE_PRESETS", "summarize_usage"]

# The four named scrape presets. A preset is sent as the scrape
# request's preset field; the server expands it into output options,
# and an output option set explicitly on the same request wins.
SCRAPE_PRESETS = [
    {
        "name": "reader",
        "description": "A page to read: front matter, then fit markdown with boilerplate trimmed.",
        "fills": "output.format frontmatter, output.fitMarkdown true",
    },
    {
        "name": "index",
        "description": "A page to index: plain text cut into heading chunks of about 512 tokens.",
        "fills": "output.format plain, heading chunking at 512 tokens with 64 tokens of overlap",
    },
    {
        "name": "research",
        "description": "A page to cite: fit markdown with numbered citations, cut into heading chunks of about 1000 tokens.",
        "fills": "output.format citations, output.fitMarkdown true, heading chunking at 1000 tokens",
    },
    {
        "name": "agent",
        "description": "A page for an agent context window: fit markdown in structured chunks, capped at 4000 tokens, links kept as text and images as alt text.",
        "fills": "output.fitMarkdown true, structured chunking at 800 tokens, a 4000 token truncate budget, link and image retention",
    },
]


class PageGleanError(Exception):
    """A refused or failed request, with the server's own words."""

    def __init__(self, message, code, status, request_id=None):
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status
        self.request_id = request_id


def _number(record, name):
    value = record.get(name) if isinstance(record, dict) else None
    return value if isinstance(value, (int, float)) and value > 0 else 0


def summarize_usage(results, price_per_thousand_tokens=None):
    """Add up the token numbers results already carry.

    Estimated markdown tokens come from scrape receipts and job
    pages, or a job's tokensSpent total when its pages are not
    present. Provider-reported language model tokens are summed
    where a result carries them. A cost figure appears only when the
    caller supplies their own price per thousand tokens, labelled as
    an estimate at that price; PageGlean charges nothing and knows
    no provider prices.
    """
    summary = {
        "results": 0,
        "markdownTokens": 0,
        "rawHtmlTokens": 0,
        "providerPromptTokens": 0,
        "providerCompletionTokens": 0,
        "providerTotalTokens": 0,
    }

    def add_tokens(value):
        if isinstance(value, dict):
            summary["markdownTokens"] += _number(value, "markdown")
            summary["rawHtmlTokens"] += _number(value, "rawHtml")

    def add_provider(value):
        if isinstance(value, dict):
            summary["providerPromptTokens"] += _number(value, "promptTokens")
            summary["providerCompletionTokens"] += _number(value, "completionTokens")
            summary["providerTotalTokens"] += _number(value, "totalTokens")

    def add_result(value):
        if not isinstance(value, dict):
            return
        summary["results"] += 1
        add_provider(value.get("providerUsage"))
        add_provider(value.get("usage"))
        add_tokens(value.get("tokens"))
        pages = value.get("pages")
        if isinstance(pages, list) and pages:
            for page in pages:
                if isinstance(page, dict):
                    add_tokens(page.get("tokens"))
        else:
            summary["markdownTokens"] += _number(value, "tokensSpent")
        nested = value.get("results")
        if isinstance(nested, list):
            for entry in nested:
                if isinstance(entry, dict):
                    add_tokens(entry.get("tokens"))

    if isinstance(results, list):
        for entry in results:
            add_result(entry)
    else:
        add_result(results)
    if price_per_thousand_tokens is not None and price_per_thousand_tokens >= 0:
        billable = summary["markdownTokens"] + summary["providerTotalTokens"]
        summary["pricePerThousandTokens"] = price_per_thousand_tokens
        summary["estimatedCost"] = round(billable / 1000 * price_per_thousand_tokens, 6)
    return summary


class PageGlean:
    def __init__(
        self,
        base_url="http://localhost:3000",
        api_key=None,
        admin_token=None,
        timeout=None,
        opener=None,
        poll_delay=1.0,
        poll_timeout=600.0,
    ):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.admin_token = admin_token
        self.timeout = timeout
        self._opener = opener or urllib.request.urlopen
        self.poll_delay = poll_delay
        self.poll_timeout = poll_timeout

    # -- transport ----------------------------------------------------

    def _send(self, path, method="GET", body=None, raw=None, content_type=None,
              filename=None, admin=False, extra_headers=None):
        payload, _headers = self._send_full(
            path, method=method, body=body, raw=raw, content_type=content_type,
            filename=filename, admin=admin, extra_headers=extra_headers,
        )
        return payload

    def _send_full(self, path, method="GET", body=None, raw=None, content_type=None,
                   filename=None, admin=False, extra_headers=None):
        headers = {}
        data = None
        if raw is not None:
            data = raw
            if content_type:
                headers["Content-Type"] = content_type
            if filename:
                headers["X-Filename"] = filename
        elif body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        credential = self.admin_token if admin else self.api_key
        if credential:
            headers["Authorization"] = "Bearer " + credential
        if extra_headers:
            headers.update(extra_headers)
        request = urllib.request.Request(
            self.base_url + path, data=data, headers=headers, method=method
        )
        try:
            with self._opener(request, timeout=self.timeout) as response:
                return response.read(), dict(response.headers.items())
        except urllib.error.HTTPError as error:
            payload = error.read()
            message = None
            code = "HTTP_ERROR"
            request_id = None
            try:
                parsed = json.loads(payload.decode("utf-8"))
                detail = parsed.get("error") or {}
                if isinstance(detail.get("message"), str):
                    message = detail["message"]
                    code = detail.get("code") or code
                    request_id = detail.get("requestId")
            except (ValueError, UnicodeDecodeError):
                pass
            raise PageGleanError(
                message or "The PageGlean server answered with status %s." % error.code,
                code,
                error.code,
                request_id,
            ) from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise PageGleanError(
                "The PageGlean server at %s could not be reached. "
                "Check the address and that the server is running." % self.base_url,
                "NETWORK",
                0,
            ) from None

    def _request(self, path, method="GET", body=None, admin=False):
        payload = self._send(path, method=method, body=body, admin=admin)
        return json.loads(payload.decode("utf-8")) if payload else None

    def _request_text(self, path):
        return self._send(path).decode("utf-8")

    def _stream(self, path):
        """Yield one parsed JSON object per NDJSON line, as it arrives."""
        headers = {}
        if self.api_key:
            headers["Authorization"] = "Bearer " + self.api_key
        request = urllib.request.Request(
            self.base_url + path, headers=headers, method="GET"
        )
        try:
            response = self._opener(request, timeout=self.timeout)
        except urllib.error.HTTPError as error:
            payload = error.read()
            message = None
            code = "HTTP_ERROR"
            request_id = None
            try:
                parsed = json.loads(payload.decode("utf-8"))
                detail = parsed.get("error") or {}
                if isinstance(detail.get("message"), str):
                    message = detail["message"]
                    code = detail.get("code") or code
                    request_id = detail.get("requestId")
            except (ValueError, UnicodeDecodeError):
                pass
            raise PageGleanError(
                message or "The PageGlean server answered with status %s." % error.code,
                code,
                error.code,
                request_id,
            ) from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise PageGleanError(
                "The PageGlean server at %s could not be reached. "
                "Check the address and that the server is running." % self.base_url,
                "NETWORK",
                0,
            ) from None
        with response:
            for raw_line in response:
                line = raw_line.decode("utf-8").strip()
                if line:
                    yield json.loads(line)

    @staticmethod
    def _clean(options):
        return {key: value for key, value in options.items() if value is not None}

    # -- server and spec ----------------------------------------------

    def health(self):
        return self._request("/health")

    def metrics(self):
        """Prometheus text metrics: counts and durations only."""
        return self._request_text("/metrics")

    def read(self, url):
        """The prefix reading route: the page as markdown text."""
        return self._request_text("/read/" + url)

    def openapi(self):
        return self._request("/api/openapi.json")

    def config_summary(self):
        return self._request("/api/config/summary")

    def jobs(self):
        return self._request("/api/jobs")

    # -- reading pages --------------------------------------------------

    def scrape(self, url, **options):
        return self._request("/api/scrape", "POST", {"url": url, **self._clean(options)})

    def scrape_with_preset(self, url, preset, **options):
        return self.scrape(url, preset=preset, **options)

    def extract(self, **fields):
        return self._request("/api/extract", "POST", self._clean(fields))

    def pick_preview(self, url):
        return self._request("/api/pick/preview", "POST", {"url": url})

    def compare(self, urls, schema=None, **options):
        return self._request(
            "/api/compare", "POST",
            self._clean({"urls": urls, "schema": schema, **options}),
        )

    def infer_schema(self, **fields):
        return self._request("/api/infer-schema", "POST", self._clean(fields))

    def ask(self, question, **fields):
        return self._request("/api/ask", "POST", {"question": question, **self._clean(fields)})

    def entities(self, **fields):
        return self._request("/api/entities", "POST", self._clean(fields))

    def map(self, url, limit=None, **options):
        return self._request(
            "/api/map", "POST", self._clean({"url": url, "limit": limit, **options})
        )

    def search(self, query, limit=None, **options):
        return self._request(
            "/api/search", "POST", self._clean({"query": query, "limit": limit, **options})
        )

    def parse(self, data, filename=None, content_type=None, pages=None,
              per_page=None, ocr=None, mode=None, ocr_api_key=None, ocr_model=None):
        query = {}
        if pages:
            query["pages"] = ",".join(str(page) for page in pages)
        if per_page:
            query["perPage"] = "1"
        if ocr is not None:
            query["ocr"] = "1" if ocr else "0"
        if mode:
            query["mode"] = mode
        path = "/api/parse"
        if query:
            path += "?" + urllib.parse.urlencode(query)
        headers = {}
        if ocr_api_key:
            headers["x-ocr-api-key"] = ocr_api_key
        if ocr_model:
            headers["x-ocr-model"] = ocr_model
        payload = self._send(
            path, method="POST", raw=data,
            content_type=content_type or "application/octet-stream", filename=filename,
            extra_headers=headers or None,
        )
        return json.loads(payload.decode("utf-8"))

    def parse_remote(self, url=None, html=None, ocr_api_key=None, ocr_model=None,
                     **options):
        """Parse a remote file URL or raw HTML. Exactly one of url and html."""
        headers = {}
        if ocr_api_key:
            headers["x-ocr-api-key"] = ocr_api_key
        if ocr_model:
            headers["x-ocr-model"] = ocr_model
        payload = self._send(
            "/api/parse", method="POST",
            body=self._clean({"url": url, "html": html, **options}),
            extra_headers=headers or None,
        )
        return json.loads(payload.decode("utf-8"))

    def speech(self, text, **options):
        """Turn text into speech audio through the configured endpoint.

        Returns a dict with the audio bytes, content type, model and
        voice. Raises PageGleanError with code SPEECH_NOT_CONFIGURED
        and status 501 when no speech endpoint is configured.
        """
        payload, headers = self._send_full(
            "/api/speech", method="POST",
            body=self._clean({"text": text, **options}),
        )
        lowered = {key.lower(): value for key, value in headers.items()}
        return {
            "audio": payload,
            "contentType": lowered.get("content-type", "application/octet-stream"),
            "model": lowered.get("x-pageglean-speech-model"),
            "voice": lowered.get("x-pageglean-speech-voice"),
        }

    def browser_capture(self, url, **options):
        return self._request(
            "/api/browser/capture", "POST", self._clean({"url": url, **options})
        )

    def create_browser_profile(self, name, engine=None):
        return self._request(
            "/api/browser/profiles", "POST",
            self._clean({"name": name, "engine": engine}),
        )

    def list_browser_profiles(self):
        return self._request("/api/browser/profiles")

    def get_browser_profile(self, profile_id):
        return self._request(
            "/api/browser/profiles/" + urllib.parse.quote(profile_id, safe="")
        )

    def delete_browser_profile(self, profile_id):
        return self._request(
            "/api/browser/profiles/" + urllib.parse.quote(profile_id, safe=""),
            method="DELETE",
        )

    # -- crawl and batch jobs -------------------------------------------

    def start_crawl(self, url, **options):
        return self._request("/api/crawl", "POST", {"url": url, **self._clean(options)})

    def get_crawl(self, job_id):
        return self._request("/api/crawl/" + urllib.parse.quote(job_id, safe=""))

    def crawl_results(self, job_id):
        return self._request("/api/crawl/%s/results" % urllib.parse.quote(job_id, safe=""))

    def cancel_crawl(self, job_id):
        return self._request(
            "/api/crawl/" + urllib.parse.quote(job_id, safe=""), method="DELETE"
        )

    def pause_crawl(self, job_id):
        return self._request(
            "/api/crawl/%s/pause" % urllib.parse.quote(job_id, safe=""), "POST", {}
        )

    def resume_crawl(self, job_id):
        return self._request(
            "/api/crawl/%s/resume" % urllib.parse.quote(job_id, safe=""), "POST", {}
        )

    def crawl_script(self, job_id):
        """The standalone scraper script repeating this crawl."""
        return self._request_text(
            "/api/crawl/%s/script" % urllib.parse.quote(job_id, safe="")
        )

    def wait_for_crawl(self, job_id):
        return self._wait_for_job("crawl", job_id)

    def stream_crawl(self, job_id):
        """Yield crawl progress events (NDJSON) until the job ends."""
        return self._stream(
            "/api/crawl/%s/stream" % urllib.parse.quote(job_id, safe="")
        )

    def start_batch(self, urls, **options):
        return self._request("/api/batch", "POST", {"urls": urls, **self._clean(options)})

    def get_batch(self, job_id):
        return self._request("/api/batch/" + urllib.parse.quote(job_id, safe=""))

    def batch_results(self, job_id):
        return self._request("/api/batch/%s/results" % urllib.parse.quote(job_id, safe=""))

    def cancel_batch(self, job_id):
        return self._request(
            "/api/batch/" + urllib.parse.quote(job_id, safe=""), method="DELETE"
        )

    def pause_batch(self, job_id):
        return self._request(
            "/api/batch/%s/pause" % urllib.parse.quote(job_id, safe=""), "POST", {}
        )

    def resume_batch(self, job_id):
        return self._request(
            "/api/batch/%s/resume" % urllib.parse.quote(job_id, safe=""), "POST", {}
        )

    def wait_for_batch(self, job_id):
        return self._wait_for_job("batch", job_id)

    def stream_batch(self, job_id):
        """Yield batch progress events (NDJSON) until the job ends."""
        return self._stream(
            "/api/batch/%s/stream" % urllib.parse.quote(job_id, safe="")
        )

    def _wait_for_job(self, kind, job_id):
        deadline = time.monotonic() + self.poll_timeout
        while True:
            summary = self._request(
                "/api/%s/%s" % (kind, urllib.parse.quote(job_id, safe=""))
            )
            status = summary.get("status")
            if status == "done":
                return self._request(
                    "/api/%s/%s/results" % (kind, urllib.parse.quote(job_id, safe=""))
                )
            if status in ("failed", "cancelled", "paused"):
                raise PageGleanError(
                    summary.get("note")
                    or "The %s job ended as %s before it finished." % (kind, status),
                    "JOB_" + status.upper(),
                    0,
                )
            if time.monotonic() > deadline:
                raise PageGleanError(
                    "The %s job did not finish in time. Its ID is %s." % (kind, job_id),
                    "TIMEOUT",
                    0,
                )
            time.sleep(self.poll_delay)

    # -- snapshots, recipes ---------------------------------------------

    def list_snapshots(self, limit=None):
        path = "/api/snapshots"
        if limit is not None:
            path += "?limit=%d" % limit
        return self._request(path)

    def get_snapshot(self, snapshot_id):
        return self._request("/api/snapshots/" + urllib.parse.quote(snapshot_id, safe=""))

    def get_snapshot_html(self, snapshot_id):
        return self._request_text(
            "/api/snapshots/%s/html" % urllib.parse.quote(snapshot_id, safe="")
        )

    def reextract_snapshot(self, snapshot_id, schema, **options):
        return self._request(
            "/api/snapshots/%s/reextract" % urllib.parse.quote(snapshot_id, safe=""),
            "POST",
            {"schema": schema, **self._clean(options)},
        )

    def list_recipes(self):
        return self._request("/api/recipes")

    def save_recipe(self, **fields):
        return self._request("/api/recipes", "POST", self._clean(fields))

    def get_recipe(self, host):
        return self._request("/api/recipes/" + urllib.parse.quote(host, safe=""))

    def delete_recipe(self, host):
        return self._request(
            "/api/recipes/" + urllib.parse.quote(host, safe=""), method="DELETE"
        )

    # -- monitors and schedules ------------------------------------------

    def create_monitor(self, **fields):
        return self._request("/api/monitors", "POST", self._clean(fields))

    def list_monitors(self):
        return self._request("/api/monitors")

    def get_monitor(self, monitor_id):
        return self._request("/api/monitors/" + urllib.parse.quote(monitor_id, safe=""))

    def list_monitor_changes(self, monitor_id, limit=None):
        path = "/api/monitors/%s/changes" % urllib.parse.quote(monitor_id, safe="")
        if limit is not None:
            path += "?limit=%d" % limit
        return self._request(path)

    def check_monitor(self, monitor_id):
        return self._request(
            "/api/monitors/%s/check" % urllib.parse.quote(monitor_id, safe=""), "POST", {}
        )

    def delete_monitor(self, monitor_id):
        return self._request(
            "/api/monitors/" + urllib.parse.quote(monitor_id, safe=""), method="DELETE"
        )

    def create_schedule(self, **fields):
        return self._request("/api/schedules", "POST", self._clean(fields))

    def list_schedules(self):
        return self._request("/api/schedules")

    def get_schedule(self, schedule_id):
        return self._request("/api/schedules/" + urllib.parse.quote(schedule_id, safe=""))

    def run_schedule(self, schedule_id):
        return self._request(
            "/api/schedules/%s/run" % urllib.parse.quote(schedule_id, safe=""), "POST", {}
        )

    def delete_schedule(self, schedule_id):
        return self._request(
            "/api/schedules/" + urllib.parse.quote(schedule_id, safe=""), method="DELETE"
        )

    # -- export and keys ---------------------------------------------------

    def export_to_quarry(self, **fields):
        return self._request("/api/export/quarry", "POST", self._clean(fields))

    def create_key(self, **fields):
        return self._request("/api/keys", "POST", self._clean(fields), admin=True)

    def list_keys(self):
        return self._request("/api/keys", admin=True)

    def key_usage(self, key_id):
        return self._request(
            "/api/keys/%s/usage" % urllib.parse.quote(key_id, safe=""), admin=True
        )

    def revoke_key(self, key_id):
        return self._request(
            "/api/keys/%s/revoke" % urllib.parse.quote(key_id, safe=""),
            "POST", {}, admin=True,
        )

    def rotate_key(self, key_id):
        return self._request(
            "/api/keys/%s/rotate" % urllib.parse.quote(key_id, safe=""),
            "POST", {}, admin=True,
        )

    # -- dashboard session ------------------------------------------------

    def create_admin_session(self, token):
        """Sign in with the admin token; the server sets a session cookie."""
        return self._request("/api/admin/session", "POST", {"token": token})

    def get_admin_session(self):
        return self._request("/api/admin/session")

    def delete_admin_session(self):
        return self._request("/api/admin/session", method="DELETE")
