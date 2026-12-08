"""Chromium proof for the playground's page-pick mode and for
shareable links that carry a result reference.

Drives the real playground in Chromium against the fixture server:

1. On the Extract tab, loads the fixture pick page into the pick
   view, clicks the price element, and checks that a price field with
   the #price selector was picked. Runs the extraction and checks the
   table shows the known price, 129.95, read through the recipe.
2. On the Scrape tab, scrapes the fixture article, checks the raw
   HTML pane stands beside the markdown, creates a shareable link,
   opens it in a fresh page, and checks the form is restored and the
   stored result is shown without a new fetch.

Prints one JSON object with the outcome and exits non-zero on the
first failed check. Run by tests/playground.test.ts; not part of the
shipped product.
"""

import json
import sys
import time

from playwright.sync_api import sync_playwright


def fail(message):
    print(json.dumps({"ok": False, "error": message}))
    sys.exit(1)


def wait_text(page, selector, needle, timeout_s=30):
    # Polls the element's text. wait_for_function is not used: the
    # playground's content security policy forbids eval, and the
    # string form of that wait is an eval.
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            if needle in page.inner_text(selector):
                return
        except Exception:
            pass
        time.sleep(0.25)
    fail(f"timed out waiting for {needle!r} in {selector}")


def main():
    playground_url = sys.argv[1]
    pick_url = sys.argv[2]
    article_url = sys.argv[3]

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page()
        page.set_default_timeout(30000)
        page.goto(playground_url)

        # --- Page-pick mode -------------------------------------------
        page.click("#tab-extract")
        page.fill("#extract-url-input", pick_url)
        page.click("#pick-load")
        frame = page.frame_locator("#pick-frame")
        frame.locator("#price").wait_for()
        frame.locator("#price").click()
        page.wait_for_selector("#pick-list li")
        pick_text = page.inner_text("#pick-list")
        if "price" not in pick_text or "#price" not in pick_text:
            fail(f"pick list does not show the price pick: {pick_text!r}")
        schema_text = page.input_value("#extract-schema-input")
        if '"price"' not in schema_text:
            fail(f"schema does not hold a price field after the pick: {schema_text!r}")
        page.click("#extract-submit")
        wait_text(page, "#extract-output", "129.95")
        extract_text = page.inner_text("#extract-output")
        if "recipe" not in extract_text:
            fail(f"extraction did not read the price through the recipe: {extract_text!r}")

        # --- Scrape with the raw HTML pane -----------------------------
        page.click("#tab-scrape")
        page.fill("#url-input", article_url)
        page.click("#submit-button")
        wait_text(page, "#output", "Gardens of the North")
        scrape_text = page.inner_text("#output")
        if "Raw HTML" not in scrape_text:
            fail("scrape result has no raw HTML pane beside the markdown")

        # --- Shareable link with a result reference --------------------
        page.click("#share-link-button")
        link = page.input_value("#share-link-output")
        if "#playground=" not in link:
            fail(f"shareable link has no encoded state: {link!r}")

        restored = browser.new_page()
        restored.set_default_timeout(30000)
        restored.goto(link)
        wait_text(restored, "#output", "Stored result")
        restored_text = restored.inner_text("#output")
        if "Gardens of the North" not in restored_text:
            fail(f"restored view does not show the stored article: {restored_text!r}")
        if restored.input_value("#url-input") != article_url:
            fail("restored page did not restore the scrape form address")

        browser.close()

    print(json.dumps({"ok": True, "price": "129.95", "pick": pick_text.strip()}))


if __name__ == "__main__":
    main()
