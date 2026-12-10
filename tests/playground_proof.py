"""Chromium proof for the whole playground: the welcome tour, the
Settings view and the model choice, the guided first-time prompts,
the error presentation, recent addresses, the theme set from
Settings, the sidebar badges, the jump-to search, and the app
sections (Jobs, Library, Monitors, Schedules, Keys) against live
fixture data.

Run by tests/playgroundProof.test.ts, which starts four servers
(plain, stub provider, keys required, rate limited) and the fixture
site. Prints one JSON verdict. Screenshots go to the directory named
by the last argument, for the report.
"""

import json
import pathlib
import sys
import time

from playwright.sync_api import sync_playwright

CHECKS = []


def fail(message):
    print(json.dumps({"ok": False, "error": message, "checks": CHECKS}))
    sys.exit(1)


def passed(name):
    CHECKS.append(name)
    print("ok:", name, flush=True)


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


def wait_hidden(page, selector, timeout_s=20):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            if not page.locator(selector).is_visible():
                return
        except Exception:
            pass
        time.sleep(0.25)
    fail(f"timed out waiting for {selector} to hide")


def wait_visible(page, selector, timeout_s=20):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            if page.locator(selector).is_visible():
                return
        except Exception:
            pass
        time.sleep(0.25)
    fail(f"timed out waiting for {selector} to be visible")


def choose_dropdown(page, selector, value):
    """Pick a value in one of the playground's custom dropdowns."""
    page.click(selector + " .pg-dropdown-trigger")
    page.click(f'{selector} .pg-dropdown-list li[data-value="{value}"]')


def shot(page, shots, name):
    page.screenshot(path=str(pathlib.Path(shots) / name))


def main():
    plain_url, llm_url, keys_url, limited_url, strict_url, fixture_url, admin_token, shots = sys.argv[1:9]
    pathlib.Path(shots).mkdir(parents=True, exist_ok=True)
    article = fixture_url + "/article"
    product = fixture_url + "/pick-product"

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()

        # ============ Plain server: tour, settings, prompts, sections
        context = browser.new_context(viewport={"width": 1280, "height": 900})
        page = context.new_page()
        page.set_default_timeout(30000)
        page.goto(plain_url + "/")

        # --- Welcome tour -------------------------------------------
        wait_visible(page, "#tour")
        if "Welcome to PageGlean" not in page.inner_text("#tour-heading"):
            fail("tour step one heading is wrong")
        shot(page, shots, "tour-step1.png")
        passed("tour-first-step")
        page.click("#tour-skip")
        wait_hidden(page, "#tour")
        passed("tour-skip")
        page.reload()
        page.wait_for_timeout(800)
        if page.locator("#tour").is_visible():
            fail("tour reopened after a reload")
        passed("tour-not-reopened")
        page.click("#section-settings")
        wait_visible(page, "#panel-settings")
        page.click("#settings-show-tour")
        wait_visible(page, "#tour")
        page.click("#tour-skip")
        wait_hidden(page, "#tour")
        passed("tour-replay-from-settings")

        # --- Settings on the front screen ---------------------------
        if page.locator("#api-key-input").count() != 0:
            fail("the front screen still carries an api-key-input field")
        if not page.locator("#settings-api-key").is_visible():
            fail("settings does not hold the API key field")
        passed("no-front-key-field")
        wait_text(page, "#server-status", "Server up")
        passed("status-line")
        wait_text(page, "#settings-llm-status", "No language model provider is configured")
        if not page.locator("#settings-model .pg-dropdown-trigger").is_disabled():
            fail("model dropdown should be disabled with no provider configured")
        passed("settings-no-provider")

        # --- Guided prompt: LLM --------------------------------------
        page.click("#section-play")
        page.click("#tab-extract")
        page.fill("#extract-url-input", product)
        page.fill("#extract-fields-input", "the price")
        page.click("#extract-submit")
        wait_visible(page, "#setup-prompt")
        if "language model is not configured" not in page.inner_text("#setup-prompt-heading"):
            fail("the LLM setup prompt heading is wrong")
        shot(page, shots, "setup-prompt-llm.png")
        passed("guided-prompt-llm-shown")
        page.click("#setup-prompt-settings")
        wait_visible(page, "#panel-settings")
        passed("guided-prompt-routes-to-settings")
        page.click("#section-play")
        page.click("#tab-extract")
        page.click("#extract-submit")
        wait_text(page, "#extract-output", "129.95")
        if page.locator("#setup-prompt").is_visible():
            fail("the LLM prompt repeated on the second attempt")
        wait_text(page, "#extract-status", "deterministic route")
        passed("deterministic-after-prompt")

        # --- Scrape and recents --------------------------------------
        page.click("#tab-scrape")
        if page.inner_text("#crumb-view") != "Scrape":
            fail("the breadcrumb does not name the Scrape mode")
        if "POST /api/scrape" not in page.inner_text("#crumb-endpoint"):
            fail("the top bar does not name the scrape endpoint")
        passed("breadcrumb")
        page.fill("#url-input", article)
        page.click("#submit-button")
        wait_text(page, "#output", "Gardens of the North")
        shot(page, shots, "scrape-result.png")
        passed("scrape-result")
        wait_visible(page, "#recents")
        if article not in page.inner_text("#recents-list"):
            fail("the scraped address is not in the recents list")
        passed("recents-appear")
        page.click("#recents-clear")
        wait_hidden(page, "#recents")
        page.click("#submit-button")
        wait_text(page, "#status", "Done.")
        wait_visible(page, "#recents")
        page.locator("#recents-list button").first.click()
        wait_text(page, "#status", "Done.")
        if "Gardens of the North" not in page.inner_text("#output"):
            fail("the recents rerun did not show the article again")
        passed("recents-rerun")

        # --- A crawl, then the Jobs section ---------------------------
        page.click("#tab-crawl")
        page.fill("#crawl-url-input", fixture_url + "/")
        page.fill("#crawl-max-pages", "3")
        page.click("#crawl-submit")
        wait_text(page, "#crawl-status", "Job done", timeout_s=90)
        page.click("#section-jobs")
        wait_text(page, "#jobs-output", "crawl")
        if "done" not in page.inner_text("#jobs-output"):
            fail("the finished crawl is not shown as done in Jobs")
        passed("jobs-list")
        wait_visible(page, "#nav-badge-jobs")
        if int(page.inner_text("#nav-badge-jobs")) < 1:
            fail("the Jobs sidebar badge does not show the live job count")
        passed("nav-badge-jobs")
        page.click("#jobs-output >> text=View results")
        wait_text(page, "#job-detail", "Results")
        passed("jobs-results")

        # --- Library ---------------------------------------------------
        page.click("#section-library")
        wait_text(page, "#library-output", article)
        page.locator("#library-output tr").filter(has_text=article).get_by_text("View").first.click()
        wait_text(page, "#library-detail", "Gardens of the North")
        page.click("#library-detail >> text=View the stored HTML")
        wait_text(page, "#library-detail", "<html")
        passed("library-view")

        # --- Monitors --------------------------------------------------
        page.click("#section-monitors")
        wait_text(page, "#monitors-output", "No monitors yet")
        page.fill("#monitor-url-input", article)
        page.fill("#monitor-interval-input", "60")
        page.click("#monitor-create-submit")
        wait_text(page, "#monitors-status", "Now watching")
        wait_text(page, "#monitors-output", article)
        passed("monitor-create")
        wait_visible(page, "#nav-badge-monitors")
        if page.inner_text("#nav-badge-monitors") != "1":
            fail("the Monitors sidebar badge does not show the live monitor count")
        passed("nav-badge-monitors")
        page.click("#monitors-output >> text=Check now")
        wait_text(page, "#monitors-status", "Check finished", timeout_s=60)
        passed("monitor-check")
        page.click("#monitors-output >> text=Changes")
        wait_text(page, "#monitor-detail", "baseline")
        passed("monitor-changes")

        # --- Schedules -------------------------------------------------
        page.click("#section-schedules")
        wait_text(page, "#schedules-output", "No schedules yet")
        choose_dropdown(page, "#schedule-kind-input", "crawl")
        page.fill("#schedule-url-input", fixture_url + "/")
        page.fill("#schedule-interval-input", "60")
        page.click("#schedule-create-submit")
        wait_text(page, "#schedules-status", "Schedule added")
        wait_text(page, "#schedules-output", "crawl")
        passed("schedule-create")
        page.click("#schedules-output >> text=Run now")
        wait_text(page, "#schedules-status", "The schedule ran", timeout_s=90)
        passed("schedule-run")
        page.click("#schedules-output >> text=Delete")
        wait_text(page, "#schedules-status", "was deleted")
        passed("schedule-delete")

        # --- Keys: gate, sign-in, create, revoke -----------------------
        page.click("#section-keys")
        wait_text(page, "#keys-gate-note", "No admin token is saved")
        page.click("#keys-open-settings")
        wait_visible(page, "#panel-settings")
        page.fill("#settings-admin-token", admin_token)
        page.keyboard.press("Tab")
        page.click("#section-keys")
        wait_visible(page, "#keys-signin")
        page.click("#keys-signin")
        wait_visible(page, "#keys-signed-in")
        passed("keys-signin-from-settings")
        page.fill("#key-name-input", "Proof key")
        page.click("#key-create-submit")
        wait_text(page, "#keys-status", "Key created.")
        secret = page.input_value("#key-secret-output")
        if not secret.startswith("pg-"):
            fail(f"the created key does not look like a pg- key: {secret!r}")
        passed("keys-create")
        page.click("#keys-output >> text=Revoke")
        wait_text(page, "#keys-status", "was revoked")
        passed("keys-revoke")
        shot(page, shots, "keys-dashboard.png")

        # --- Jump-to search -------------------------------------------
        page.keyboard.press("Control+k")
        page.fill("#jump-input", "endpoints")
        wait_visible(page, "#jump-list")
        page.keyboard.press("Enter")
        wait_visible(page, "#panel-endpoints")
        wait_text(page, "#endpoints-status", "endpoints read")
        if page.inner_text("#crumb-section") != "Endpoints":
            fail("the breadcrumb does not name the Endpoints section")
        passed("jump-search")

        # --- Error presentation: blocked address -----------------------
        # On the strict server, whose destination policy is on (the
        # plain server allows private addresses for the fixture site,
        # which turns the policy off by design).
        strict_page = context.new_page()
        strict_page.set_default_timeout(30000)
        strict_page.goto(strict_url + "/")
        wait_visible(strict_page, "#tour")
        strict_page.click("#tour-skip")
        strict_page.fill("#url-input", "http://198.18.0.5/")
        strict_page.click("#submit-button")
        wait_text(strict_page, "#output", "BLOCKED_ADDRESS")
        error_text = strict_page.inner_text("#output .error")
        if "refuses private, reserved" not in error_text:
            fail("the blocked-address error has no next-step note")
        shot(strict_page, shots, "error-blocked.png")
        passed("error-blocked-address")
        strict_page.close()

        # --- Theme: set in Settings, and only there ---------------------
        if page.locator("#theme-toggle").count() != 0:
            fail("a theme control still sits in the chrome")
        if page.locator(".sidebar-footer .pg-dropdown").count() != 0:
            fail("the sidebar footer carries a control besides the Settings entry")
        passed("theme-only-in-settings")
        page.click("#section-settings")
        choose_dropdown(page, "#settings-theme", "dark")
        page.wait_for_timeout(300)
        if page.locator("html").get_attribute("data-theme") != "dark":
            fail("the Settings theme choice did not set the dark theme")
        if "logo-dark.svg" not in (page.locator("#brand-mark").get_attribute("src") or ""):
            fail("the sidebar mark did not swap to the dark master")
        passed("theme-dark-from-settings")
        page.click("#section-play")
        page.click("#tab-scrape")
        page.fill("#url-input", article)
        page.click("#submit-button")
        wait_text(page, "#output", "Gardens of the North")
        shot(page, shots, "dark-scrape.png")
        page.reload()
        page.wait_for_timeout(600)
        if page.locator("html").get_attribute("data-theme") != "dark":
            fail("the dark theme did not persist across a reload")
        passed("dark-mode-persists")
        page.click("#section-settings")
        if page.locator("#settings-theme").get_attribute("data-value") != "dark":
            fail("the Settings theme choice does not agree with the applied theme after a reload")
        passed("theme-settings-agree")
        choose_dropdown(page, "#settings-theme", "light")
        page.wait_for_timeout(300)
        if page.locator("html").get_attribute("data-theme") != "light":
            fail("the Settings theme choice did not return to light")
        passed("theme-back-to-light")

        # --- Layout captures (inspected by the agent, not asserted) -----
        for view, button in [
            ("play-scrape", "#section-play"),
            ("jobs", "#section-jobs"),
            ("library", "#section-library"),
            ("monitors", "#section-monitors"),
            ("schedules", "#section-schedules"),
            ("keys", "#section-keys"),
            ("endpoints", "#section-endpoints"),
            ("settings", "#section-settings"),
        ]:
            page.click(button)
            page.wait_for_timeout(900)
            shot(page, shots, f"layout-{view}.png")
        page.click("#section-play")
        page.click("#tab-extract")
        page.wait_for_timeout(600)
        shot(page, shots, "layout-play-extract.png")
        page.set_viewport_size({"width": 390, "height": 844})
        for view, button in [
            ("play-scrape", "#section-play"),
            ("jobs", "#section-jobs"),
            ("library", "#section-library"),
            ("monitors", "#section-monitors"),
            ("schedules", "#section-schedules"),
            ("keys", "#section-keys"),
            ("endpoints", "#section-endpoints"),
            ("settings", "#section-settings"),
        ]:
            page.click(button)
            page.wait_for_timeout(900)
            shot(page, shots, f"layout-m-{view}.png")
        page.click("#section-play")
        page.click("#tab-extract")
        page.wait_for_timeout(600)
        shot(page, shots, "layout-m-play-extract.png")
        page.click("#section-settings")
        choose_dropdown(page, "#settings-theme", "dark")
        page.wait_for_timeout(400)
        shot(page, shots, "layout-m-dark.png")
        choose_dropdown(page, "#settings-theme", "light")
        page.wait_for_timeout(300)
        passed("layout-captures")
        context.close()

        # ============ Stub provider server: the model choice
        context = browser.new_context(viewport={"width": 1280, "height": 900})
        page = context.new_page()
        page.set_default_timeout(30000)
        page.goto(llm_url + "/")
        wait_visible(page, "#tour")
        page.click("#tour-skip")
        wait_text(page, "#server-status", "Server up")
        page.click("#section-settings")
        wait_text(page, "#settings-llm-status", "custom endpoint")
        models = page.locator("#settings-model .pg-dropdown-list li").all_text_contents()
        if "proof-chat:7b" not in models:
            fail(f"the models list does not offer the stub models: {models!r}")
        choose_dropdown(page, "#settings-submodel", "proof-chat:7b")
        shot(page, shots, "settings-llm.png")
        passed("settings-model-choice")
        page.click("#section-play")
        page.click("#tab-extract")
        page.fill("#extract-url-input", product)
        page.fill("#extract-fields-input", "the price")
        page.click("#extract-submit")
        wait_text(page, "#extract-output", "129.95")
        if "model proof-chat:7b" not in page.inner_text("#extract-output"):
            fail("the extraction does not record the sub-model chosen in Settings")
        passed("model-choice-recorded")
        page.fill("#extract-url-input", fixture_url + "/product")
        page.click("#infer-schema")
        wait_text(page, "#extract-status", "model proof-chat:7b")
        passed("infer-with-model")
        context.close()

        # ============ Keys-required server: the API key prompt
        context = browser.new_context(viewport={"width": 1280, "height": 900})
        page = context.new_page()
        page.set_default_timeout(30000)
        page.goto(keys_url + "/")
        wait_visible(page, "#tour")
        page.click("#tour-skip")
        page.fill("#url-input", article)
        page.click("#submit-button")
        wait_visible(page, "#setup-prompt")
        if "requires an API key" not in page.inner_text("#setup-prompt-heading"):
            fail("the API key prompt heading is wrong")
        shot(page, shots, "setup-prompt-key.png")
        passed("guided-prompt-apikey-shown")
        # Make a real key through the API, as the operator would.
        request = context.request
        signin = request.post(
            keys_url + "/api/admin/session",
            headers={"X-PageGlean-Admin": "1", "Content-Type": "application/json"},
            data=json.dumps({"token": admin_token}),
        )
        if not signin.ok:
            fail("admin sign-in through the API failed")
        created = request.post(
            keys_url + "/api/keys",
            headers={"X-PageGlean-Admin": "1", "Content-Type": "application/json"},
            data=json.dumps({"name": "Proof", "scopes": ["scrape"]}),
        )
        if not created.ok:
            fail("key creation through the API failed")
        secret = created.json()["secret"]
        page.click("#setup-prompt-settings")
        wait_visible(page, "#panel-settings")
        page.fill("#settings-api-key", secret)
        page.keyboard.press("Tab")
        page.click("#section-play")
        page.click("#submit-button")
        wait_text(page, "#output", "Gardens of the North")
        passed("apikey-configured-action-proceeds")
        context.close()
        # A saved but wrong key gets the error presentation instead.
        # A fresh context: the admin session cookie from the sign-in
        # above is itself a full credential (the operator is not
        # scoped by their own keys), so the bad key is only refused
        # where no admin session exists.
        context = browser.new_context(viewport={"width": 1280, "height": 900})
        page = context.new_page()
        page.set_default_timeout(30000)
        page.goto(keys_url + "/")
        wait_visible(page, "#tour")
        page.click("#tour-skip")
        page.click("#section-settings")
        page.fill("#settings-api-key", "pg-bogus-key")
        page.keyboard.press("Tab")
        page.click("#section-play")
        page.fill("#url-input", article)
        page.click("#submit-button")
        wait_text(page, "#output", "UNAUTHORIZED")
        error_text = page.inner_text("#output .error")
        if "was not accepted" not in error_text:
            fail("the bad-key error does not say the key was not accepted")
        if not page.locator("#output .error button").is_visible():
            fail("the bad-key error has no Settings button")
        shot(page, shots, "error-bad-key.png")
        passed("error-bad-key")
        context.close()

        # ============ Rate-limited server
        context = browser.new_context(viewport={"width": 1280, "height": 900})
        page = context.new_page()
        page.set_default_timeout(30000)
        page.goto(limited_url + "/")
        wait_visible(page, "#tour")
        page.click("#tour-skip")
        page.fill("#url-input", article)
        for attempt in range(4):
            page.click("#submit-button")
            page.wait_for_timeout(1200)
        wait_text(page, "#output", "RATE_LIMITED")
        error_text = page.inner_text("#output .error")
        if "Wait a few seconds" not in error_text:
            fail("the rate-limit error has no wait-and-retry note")
        shot(page, shots, "error-rate-limit.png")
        passed("error-rate-limit")
        context.close()

        browser.close()

    print(json.dumps({"ok": True, "checks": CHECKS}))


if __name__ == "__main__":
    main()
