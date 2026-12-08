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
import os
import sys
from urllib.parse import unquote, urlparse


def proxy_from_env(url: str):
    """Build a Playwright proxy setting from the environment, if one is set.

    Chromium does not read HTTP_PROXY and friends by itself, so without
    this the browser cannot reach the web on machines that sit behind a
    proxy, even though the plain fetcher on the Node side can.
    """
    scheme = urlparse(url).scheme
    if scheme == "https":
        raw = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    else:
        raw = os.environ.get("HTTP_PROXY") or os.environ.get("http_proxy")
    if not raw:
        return None
    parsed = urlparse(raw)
    if not parsed.hostname:
        return None
    server = f"{parsed.scheme}://{parsed.hostname}"
    if parsed.port:
        server += f":{parsed.port}"
    proxy = {"server": server}
    if parsed.username:
        proxy["username"] = unquote(parsed.username)
    if parsed.password:
        proxy["password"] = unquote(parsed.password)
    bypass = os.environ.get("NO_PROXY") or os.environ.get("no_proxy")
    if bypass:
        proxy["bypass"] = bypass
    return proxy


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
            browser = playwright.chromium.launch(headless=True, proxy=proxy_from_env(url))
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
