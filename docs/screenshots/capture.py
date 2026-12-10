#!/usr/bin/env python3
"""Captures the README screenshots and the playground recording.

Runs the real app (via capture-server.ts) against the test fixture
site, drives the playground in Chromium at 1280x860, and writes:

  settings.png          the Settings section: the API key and admin
                        token fields, the server address, and the AI
                        section reporting no provider configured
  dashboard-keys.png    the Keys section with one key created
  scrape-result.png     a finished scrape of the fixture article
  crawl-view.png        a finished crawl of the fixture site
  jobs.png              the Jobs section with the finished crawl
  schema-builder.png    the Extract view's schema builder, with a
                        finished extraction under it
  dark-mode.png         a finished scrape with the dark theme on
  playground-scrape.mp4 and playground-scrape.gif
                        a recording of one scrape being run

Every capture is of the running application; nothing is mocked up.
The first visit in each browser shows the welcome tour, which the
captures skip the way a returning user would not see it. The video
comes out of Playwright as a .webm and is converted with ffmpeg. Run
from the repo root with the workspace Playwright Python:

  PLAYWRIGHT_BROWSERS_PATH=~/workspace/tools/pw-browsers \
    ~/workspace/tools/pwenv/bin/python docs/screenshots/capture.py
"""

import json
import os
import pathlib
import signal
import subprocess
import time

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = ROOT / "docs" / "screenshots"
URLS_FILE = pathlib.Path("/tmp/pg-capture-urls.json")
VIDEO_DIR = pathlib.Path("/tmp/pg-capture-video")


def wait_for_urls():
    for _ in range(100):
        if URLS_FILE.exists():
            return json.loads(URLS_FILE.read_text())
        time.sleep(0.2)
    raise RuntimeError("the capture server did not start")


def poll_text(page, selector, needle, timeout_s=40):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        if needle in page.locator(selector).inner_text():
            return
        page.wait_for_timeout(400)
    raise RuntimeError(f"timed out waiting for {needle!r} in {selector}")


def choose_dropdown(page, selector, value):
    """Pick a value in one of the playground's custom dropdowns."""
    page.click(selector + " .pg-dropdown-trigger")
    page.click(f'{selector} .pg-dropdown-list li[data-value="{value}"]')


def skip_tour(page):
    if page.locator("#tour").is_visible():
        page.click("#tour-skip")
        page.wait_for_selector("#tour", state="hidden")


def main():
    URLS_FILE.unlink(missing_ok=True)
    server = subprocess.Popen(
        ["npx", "tsx", "docs/screenshots/capture-server.ts"],
        cwd=ROOT,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    try:
        urls = wait_for_urls()
        app, fixture = urls["app"], urls["fixture"]
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch()
            page = browser.new_page(viewport={"width": 1280, "height": 860})
            page.goto(app)
            skip_tour(page)

            # Settings first: the admin token is saved there, and the
            # Keys section then signs in with it.
            page.click("#section-settings")
            page.fill("#settings-admin-token", "capture-admin")
            page.keyboard.press("Tab")
            page.wait_for_timeout(400)
            # Back to the very top before the full-page capture: the
            # fill above scrolls the token field into view, and a
            # capture taken from there crops the Settings heading.
            page.evaluate("window.scrollTo(0, 0)")
            page.wait_for_timeout(200)
            page.screenshot(path=str(OUT / "settings.png"), full_page=True)
            print("wrote settings.png")

            # The Keys dashboard, signed in, with one key created.
            page.click("#section-keys")
            page.click("#keys-signin")
            page.wait_for_selector("#keys-signed-in:not([hidden])")
            page.fill("#key-name-input", "Production")
            page.click("#key-create-submit")
            poll_text(page, "#keys-output", "Production")
            page.wait_for_timeout(400)
            page.screenshot(path=str(OUT / "dashboard-keys.png"), full_page=True)
            print("wrote dashboard-keys.png")

            # A finished scrape of the fixture article.
            page.click("#section-play")
            page.click("#tab-scrape")
            page.fill("#url-input", fixture + "/article")
            page.click("#submit-button")
            poll_text(page, "#output", "Gardens of the North")
            page.locator("#output").scroll_into_view_if_needed()
            page.wait_for_timeout(300)
            page.screenshot(path=str(OUT / "scrape-result.png"))
            print("wrote scrape-result.png")

            # A finished crawl of the fixture site.
            page.click("#tab-crawl")
            page.fill("#crawl-url-input", fixture + "/")
            page.fill("#crawl-max-pages", "5")
            page.click("#crawl-submit")
            poll_text(page, "#crawl-status", "Job done.", timeout_s=60)
            page.locator("#crawl-output").scroll_into_view_if_needed()
            page.wait_for_timeout(300)
            page.screenshot(path=str(OUT / "crawl-view.png"))
            print("wrote crawl-view.png")

            # The same crawl, listed in the Jobs section.
            page.click("#section-jobs")
            poll_text(page, "#jobs-output", "done")
            page.wait_for_timeout(300)
            page.screenshot(path=str(OUT / "jobs.png"), full_page=True)
            print("wrote jobs.png")

            # The schema builder, with a finished extraction under it.
            page.click("#section-play")
            page.click("#tab-extract")
            page.fill("#extract-url-input", fixture + "/product")
            # Reduce the builder's starting fields to one row (the
            # builder keeps at least one field by design), reuse that
            # row for the first field, and add the second.
            while page.locator(".schema-field-remove").count() > 1:
                page.locator(".schema-field-remove").first.click()
            first = page.locator(".schema-builder-row").nth(0)
            first.locator(".schema-field-name").fill("title")
            choose_dropdown(page, ".schema-builder-row >> nth=0 >> .schema-field-type", "string")
            page.click("#schema-add-field")
            second = page.locator(".schema-builder-row").nth(1)
            second.locator(".schema-field-name").fill("price")
            choose_dropdown(page, ".schema-builder-row >> nth=1 >> .schema-field-type", "number")
            page.click("#extract-submit")
            poll_text(page, "#extract-output", "129.95")
            page.locator("#extract-form").scroll_into_view_if_needed()
            page.wait_for_timeout(300)
            page.screenshot(path=str(OUT / "schema-builder.png"))
            print("wrote schema-builder.png")

            # The dark theme over a finished scrape. The theme is
            # set in Settings, the only place it lives.
            page.click("#section-settings")
            choose_dropdown(page, "#settings-theme", "dark")
            page.wait_for_timeout(300)
            page.click("#section-play")
            page.click("#tab-scrape")
            page.wait_for_timeout(400)
            page.locator("#output").scroll_into_view_if_needed()
            page.wait_for_timeout(300)
            page.screenshot(path=str(OUT / "dark-mode.png"))
            print("wrote dark-mode.png")

            # The recording: one scrape, run at reading pace.
            VIDEO_DIR.mkdir(parents=True, exist_ok=True)
            context = browser.new_context(
                viewport={"width": 1280, "height": 800},
                record_video_dir=str(VIDEO_DIR),
                record_video_size={"width": 1280, "height": 800},
            )
            video_page = context.new_page()
            video_page.goto(app)
            skip_tour(video_page)
            video_page.wait_for_timeout(800)
            video_page.type("#url-input", fixture + "/article", delay=45)
            video_page.wait_for_timeout(400)
            video_page.click("#submit-button")
            poll_text(video_page, "#output", "Gardens of the North")
            video_page.wait_for_timeout(1800)
            context.close()
            browser.close()

        webm = next(VIDEO_DIR.glob("*.webm"))
        mp4 = OUT / "playground-scrape.mp4"
        gif = OUT / "playground-scrape.gif"
        subprocess.run(
            ["ffmpeg", "-y", "-i", str(webm), "-movflags", "+faststart",
             "-pix_fmt", "yuv420p", str(mp4)],
            check=True, capture_output=True,
        )
        subprocess.run(
            ["ffmpeg", "-y", "-i", str(webm), "-vf",
             "fps=10,scale=900:-1:flags=lanczos,split[s0][s1];"
             "[s0]palettegen[p];[s1][p]paletteuse",
             str(gif)],
            check=True, capture_output=True,
        )
        print("wrote playground-scrape.mp4 and playground-scrape.gif")
    finally:
        # The whole process group: terminating only the npx wrapper
        # leaves the tsx child holding the port.
        os.killpg(server.pid, signal.SIGTERM)


if __name__ == "__main__":
    main()
