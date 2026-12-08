#!/usr/bin/env python3
"""Render one page in headless Chromium and print the result as JSON.

Usage: render_page.py <url> <timeout_ms> <user_agent>

Prints exactly one JSON object on stdout:
  {"status": int, "finalUrl": str, "html": str}
or, on failure:
  {"error": str}

The Node side of PageGlean checks the URL against its address guard before
calling this script, and passes its own user agent through so the browser
names the same agent as the plain fetcher.
"""

import json
import sys


def main() -> int:
    if len(sys.argv) != 4:
        print(json.dumps({"error": "usage: render_page.py <url> <timeout_ms> <user_agent>"}))
        return 1

    url = sys.argv[1]
    timeout_ms = int(sys.argv[2])
    user_agent = sys.argv[3]

    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print(json.dumps({"error": "Playwright is not installed for this Python. Install it with: pip install playwright, then run: playwright install chromium"}))
        return 1

    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            try:
                context = browser.new_context(user_agent=user_agent)
                page = context.new_page()
                response = page.goto(url, wait_until="networkidle", timeout=timeout_ms)
                html = page.content()
                result = {
                    "status": response.status if response is not None else 0,
                    "finalUrl": page.url,
                    "html": html,
                }
            finally:
                browser.close()
    except Exception as exc:  # one JSON line either way; the caller decides
        print(json.dumps({"error": f"{type(exc).__name__}: {exc}"}))
        return 1

    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
