"""Request regression for the playground: for every Play mode, the
body the form actually sends must be accepted by the API schemas
(never a 400 INVALID_REQUEST), and the fields named in the generated
request code must be a subset of the fields actually sent, so the
code shown to the reader can never promise a field the form does
not send.

Run by tests/playgroundRequests.test.ts, which starts the app and
the fixture site and passes their base URLs. Prints one JSON
verdict.
"""

import json
import sys
import time

from playwright.sync_api import sync_playwright


def fail(message):
    print(json.dumps({"ok": False, "error": message}))
    sys.exit(1)


def wait_text(page, selector, needle, timeout_s=40):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            if needle in page.inner_text(selector):
                return
        except Exception:
            pass
        time.sleep(0.25)
    fail(f"timed out waiting for {needle!r} in {selector}")


def snippet_fields(page):
    """The field names in the JSON body inside the curl snippet."""
    text = page.input_value("#snippet-output")
    start = text.find("{")
    end = text.rfind("}")
    if start < 0 or end <= start:
        return set()
    try:
        return set(json.loads(text[start : end + 1]).keys())
    except Exception:
        return set()


def main():
    app_url, fixture_url = sys.argv[1], sys.argv[2]
    sent = {}
    statuses = {}

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page(viewport={"width": 1280, "height": 900})
        page.set_default_timeout(30000)

        def on_request(request):
            if request.method == "POST" and "/api/" in request.url:
                path = request.url.split("?")[0].rstrip("/").split("/")[-1]
                try:
                    sent[path] = json.loads(request.post_data or "{}")
                except Exception:
                    sent[path] = {}

        def on_response(response):
            if response.request.method == "POST" and "/api/" in response.url:
                path = response.url.split("?")[0].rstrip("/").split("/")[-1]
                statuses[path] = response.status

        page.on("request", on_request)
        page.on("response", on_response)
        page.goto(app_url + "/")
        if page.locator("#tour").is_visible():
            page.click("#tour-skip")

        checks = []

        def check_mode(mode, path, fill, submit, done_selector, done_text):
            page.click("#tab-" + mode)
            fill()
            # The snippet is generated from the same form state.
            shown = snippet_fields(page)
            page.click(submit)
            wait_text(page, done_selector, done_text)
            body = sent.get(path)
            if body is None:
                fail(f"{mode}: no request to /api/{path} was captured")
            if statuses.get(path) == 400:
                fail(f"{mode}: the API answered 400 for the body the form sent: {body}")
            extra = shown - set(body.keys())
            if extra:
                fail(f"{mode}: the snippet names fields the form did not send: {sorted(extra)}")
            checks.append(mode)

        article = fixture_url + "/article"
        product = fixture_url + "/product"

        check_mode(
            "scrape",
            "scrape",
            lambda: page.fill("#url-input", article),
            "#submit-button",
            "#output",
            "Gardens of the North",
        )
        check_mode(
            "crawl",
            "crawl",
            lambda: (page.fill("#crawl-url-input", fixture_url + "/"), page.fill("#crawl-max-pages", "3")),
            "#crawl-submit",
            "#crawl-status",
            "Job",
        )
        check_mode(
            "map",
            "map",
            lambda: page.fill("#map-url-input", fixture_url + "/"),
            "#map-submit",
            "#map-output",
            "http",
        )
        check_mode(
            "batch",
            "batch",
            lambda: page.fill("#batch-urls-input", article + "\n" + product),
            "#batch-submit",
            "#batch-status",
            "Job",
        )
        check_mode(
            "extract",
            "extract",
            lambda: page.fill("#extract-url-input", product),
            "#extract-submit",
            "#extract-output",
            "129.95",
        )

        # The data sections' request code points at their endpoints.
        for section, path in [
            ("jobs", "/api/jobs"),
            ("library", "/api/snapshots"),
            ("monitors", "/api/monitors"),
            ("schedules", "/api/schedules"),
            ("settings", "/api/config/summary"),
        ]:
            page.click("#section-" + section)
            page.wait_for_timeout(400)
            code = page.input_value("#snippet-output")
            if path not in code:
                fail(f"section {section}: the request code does not name {path}: {code!r}")
            checks.append("section-" + section)

        browser.close()

    print(json.dumps({"ok": True, "checks": checks}))


if __name__ == "__main__":
    main()
