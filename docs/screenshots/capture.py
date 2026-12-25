#!/usr/bin/env python3
"""Captures the README screenshots and the playground recording.

Runs the real app (via capture-server.ts) against the test fixture
site, drives the playground in Chromium at 1440x1000, and writes the
set the README carries:

  scrape.png              the Scrape view, form and Scrape button
  crawl.png               the Crawl view, form and recent addresses
  extract.png             the Extract view and the schema builder
  jobs.png                the Jobs view with one finished crawl
  settings.png            the Settings view, no key or token filled in
  endpoints.png           the API endpoints view
  playground-scrape.mp4   a recording of one scrape being run
  playground-scrape.gif   the same recording as a GIF, same size

Every capture is of the running application; nothing is mocked up.
One crawl of the fixture site is run first so Jobs and the recent
addresses show real entries, then the page is reloaded so no result
panel is left open. Each screenshot is taken at a scroll offset
chosen so the bottom edge falls in the gap between sections: no
button, heading, or sentence is cut in half. The welcome tour is
marked seen before the first page load, the way a returning user's
browser would have it, so the recording opens on the Scrape view
with the preset dropdown closed. The video comes out of Playwright
as a .webm and is converted with ffmpeg. Run from the repo root
with the workspace Playwright Python:

  PLAYWRIGHT_BROWSERS_PATH=~/workspace/tools/pw-browsers \
    ~/workspace/tools/pwenv/bin/python docs/screenshots/capture.py
"""

import json
import os
import pathlib
import shutil
import signal
import subprocess
import time

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = ROOT / "docs" / "screenshots"
URLS_FILE = pathlib.Path("/tmp/pg-capture-urls.json")
DATA_DIR = pathlib.Path("/tmp/pg-capture-data")
VIDEO_DIR = pathlib.Path("/tmp/pg-capture-video")
VIEWPORT = {"width": 1440, "height": 1000}


def wait_for_urls():
    for _ in range(100):
        if URLS_FILE.exists():
            return json.loads(URLS_FILE.read_text())
        time.sleep(0.2)
    raise RuntimeError("the capture server did not start")


def poll_text(page, selector, needle, timeout_s=60):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        if needle in page.locator(selector).inner_text():
            return
        page.wait_for_timeout(400)
    raise RuntimeError(f"timed out waiting for {needle!r} in {selector}")


def shoot(page, name, scroll_top):
    page.evaluate(
        "top => window.scrollTo({ top, behavior: 'instant' })", scroll_top
    )
    page.wait_for_timeout(400)
    page.screenshot(path=str(OUT / name))
    print(f"wrote {name}")


def main():
    URLS_FILE.unlink(missing_ok=True)
    shutil.rmtree(DATA_DIR, ignore_errors=True)
    shutil.rmtree(VIDEO_DIR, ignore_errors=True)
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
            context = browser.new_context(viewport=VIEWPORT)
            context.add_init_script(
                "localStorage.setItem('pageglean-tour-seen', '1')"
            )
            page = context.new_page()
            page.goto(app)
            page.wait_for_timeout(600)

            # One real crawl of the fixture site, so Jobs lists a
            # finished job and the recent addresses hold its address.
            page.click("#tab-crawl")
            page.fill("#crawl-url-input", fixture + "/")
            page.click("#crawl-submit")
            poll_text(page, "#crawl-status", "Job done.")
            page.reload()
            page.wait_for_timeout(800)

            page.click("#section-play")
            page.click("#tab-scrape")
            page.wait_for_timeout(400)
            shoot(page, "scrape.png", 0)

            page.click("#tab-crawl")
            page.wait_for_timeout(400)
            shoot(page, "crawl.png", 65)

            page.click("#tab-extract")
            page.wait_for_timeout(400)
            shoot(page, "extract.png", 75)

            page.click("#section-jobs")
            poll_text(page, "#jobs-output", "done")
            shoot(page, "jobs.png", 125)

            # Settings with nothing filled in: the API key field
            # shows only its pg-... placeholder and the admin token
            # field is empty, so no secret reaches the capture.
            page.click("#section-settings")
            page.wait_for_timeout(600)
            shoot(page, "settings.png", 115)

            page.click("#section-endpoints")
            poll_text(page, "#endpoints-status", "endpoints read")
            shoot(page, "endpoints.png", 14)
            context.close()

            # The recording: one scrape, run at reading pace, then a
            # smooth scroll down to the result.
            VIDEO_DIR.mkdir(parents=True, exist_ok=True)
            context = browser.new_context(
                viewport=VIEWPORT,
                record_video_dir=str(VIDEO_DIR),
                record_video_size=VIEWPORT,
            )
            context.add_init_script(
                "localStorage.setItem('pageglean-tour-seen', '1')"
            )
            video_page = context.new_page()
            video_page.goto(app)
            video_page.wait_for_timeout(700)
            video_page.type("#url-input", fixture + "/article", delay=30)
            video_page.wait_for_timeout(400)
            video_page.click("#submit-button")
            poll_text(video_page, "#output", "Gardens of the North")
            video_page.wait_for_timeout(500)
            video_page.evaluate(
                """() => {
                  const out = document.getElementById('output');
                  const top = out.getBoundingClientRect().top
                    + window.scrollY - 90;
                  window.scrollTo({ top, behavior: 'smooth' });
                }"""
            )
            video_page.wait_for_timeout(2200)
            context.close()
            browser.close()

        webm = next(VIDEO_DIR.glob("*.webm"))
        mp4 = OUT / "playground-scrape.mp4"
        subprocess.run(
            ["ffmpeg", "-y", "-ss", "0.75", "-i", str(webm), "-movflags", "+faststart",
             "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "26",
             "-preset", "slow", str(mp4)],
            check=True, capture_output=True,
        )
        print("wrote playground-scrape.mp4")
        gif = OUT / "playground-scrape.gif"
        subprocess.run(
            ["ffmpeg", "-y", "-ss", "0.75", "-i", str(webm), "-filter_complex",
             "[0:v]fps=8,scale=1440:-1:flags=lanczos,split[a][b];"
             "[a]palettegen=max_colors=64[p];"
             "[b][p]paletteuse=dither=none",
             str(gif)],
            check=True, capture_output=True,
        )
        print("wrote playground-scrape.gif")
    finally:
        # The whole process group: terminating only the npx wrapper
        # leaves the tsx child holding the port.
        os.killpg(server.pid, signal.SIGTERM)


if __name__ == "__main__":
    main()
