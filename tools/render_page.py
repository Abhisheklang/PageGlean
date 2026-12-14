#!/usr/bin/env python3
"""Render one page in headless Chromium and print the result as JSON.

Usage: render_page.py <url> <timeout_ms> <user_agent> [options_json]

The optional options argument is one JSON object:
  {"actions": [...], "screenshot": bool, "visibleText": bool,
   "collectRequests": bool}
Actions are a bounded list the caller chose from a fixed set (wait,
scroll, click by selector, type into a selector); each runs in order
before the page is read, and each one's outcome is reported. The
options may also carry caller page controls the Node side has already
validated: allowlisted headers (sent only to the target host, stripped
elsewhere by the route handler), domain-scoped cookies, viewport,
locale, time zone, a referer, a wait-for selector or text, iframe and
shadow-DOM inlining, one caller proxy, and, only when the caller set
the explicit opt-in the Node side checks, a size- and time-capped
script run inside the rendered page. The options may also ask for
browser-depth captures: a full-page screenshot, a page PDF and an
MHTML snapshot (Chromium only; other engines answer with a warning
instead), console messages, a network record with methods and
statuses, and file downloads. Downloads are refused at the context
level unless a capture asks for them, and a captured download must
pass a type allowlist (executables and HTML are always refused) and
a size cap before its bytes are returned; refused downloads are
reported with the reason. A persistent profile's storage state may
ride in and back out through the options; the Node side encrypts it
at rest and never serves it to callers. The engine may be Chromium,
Firefox or WebKit, and Chromium may be a remote browser the operator
configured over CDP; the address policy applies the same way in
every case.

Prints exactly one JSON object on stdout:
  {"status": int, "finalUrl": str, "html": str, ...}
with "screenshot" (base64 PNG of the visible viewport), "visibleText"
and "requests" added when the options asked for them, and
"actionResults" when actions ran. On failure:
  {"error": str}

The Node side of PageGlean checks the URL against its address guard before
calling this script, and passes its own user agent through so the browser
names the same agent as the plain fetcher.

The guard's policy switches arrive in the environment:
  PAGEGLEAN_HELPER_ALLOW_PRIVATE=1 turns the address policy off entirely,
  for operators who deliberately fetch local addresses.
  PAGEGLEAN_HELPER_ALLOW_BENCHMARKING=1 additionally allows 198.18.0.0/15,
  for networks whose DNS answers public names with placeholder addresses
  from that range.

With the policy on, every request the browser makes, the main navigation,
redirects and subresources alike, is checked before it is sent: the
scheme must be http or https, the port must be 80 or 443, internal names
are refused, and every address the host name resolves to must be a public
address under the same range rules the Node fetcher uses, including the
translated forms that embed an IPv4 address inside an IPv6 one. A request
that fails any check is aborted before it leaves the browser.

Two limits of this design are worth knowing. Chromium resolves a name
again when it connects, so unlike the Node fetcher, which connects only
to the addresses it validated, the browser cannot be pinned to the exact
addresses checked here; the check runs per request and fails closed, but
a DNS answer that changes between the check and the connect is a smaller
window than no check at all, not a closed one. And when Chromium is
configured to use a proxy, the proxy resolves names itself; the check
here resolves locally, which can disagree with the proxy on networks with
split DNS.
"""

import base64
import ipaddress
import json
import os
import re
import socket
import sys
import tempfile
from urllib.parse import unquote, urlparse

ALLOW_PRIVATE = os.environ.get("PAGEGLEAN_HELPER_ALLOW_PRIVATE") == "1"
ALLOW_BENCHMARKING = os.environ.get("PAGEGLEAN_HELPER_ALLOW_BENCHMARKING") == "1"

BLOCKED_IPV4_NETWORKS = [
    ipaddress.ip_network(cidr)
    for cidr in (
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.0.0.0/24",
        "192.0.2.0/24",
        "192.88.99.0/24",
        "192.168.0.0/16",
        "198.51.100.0/24",
        "203.0.113.0/24",
        "224.0.0.0/4",
        "240.0.0.0/4",
    )
]
BENCHMARK_NETWORK = ipaddress.ip_network("198.18.0.0/15")

BLOCKED_IPV6_NETWORKS = [
    ipaddress.ip_network(cidr)
    for cidr in (
        "64:ff9b:1::/48",
        "100::/64",
        "2001:db8::/32",
        "3fff::/20",
        "fc00::/7",
        "fe80::/10",
        "ff00::/8",
    )
]
GLOBAL_IPV6 = ipaddress.ip_network("2000::/3")
NAT64_WELL_KNOWN = ipaddress.ip_network("64:ff9b::/96")
IPV4_COMPATIBLE = ipaddress.ip_network("::/96")


def ipv4_blocked(addr) -> bool:
    if not ALLOW_BENCHMARKING and addr in BENCHMARK_NETWORK:
        return True
    return any(addr in net for net in BLOCKED_IPV4_NETWORKS)


def ipv6_blocked(addr) -> bool:
    embedded = None
    if addr.ipv4_mapped is not None:
        embedded = addr.ipv4_mapped
    elif addr in NAT64_WELL_KNOWN:
        embedded = ipaddress.IPv4Address(int(addr) & 0xFFFFFFFF)
    elif addr in IPV4_COMPATIBLE:
        embedded = ipaddress.IPv4Address(int(addr) & 0xFFFFFFFF)
    elif addr.sixtofour is not None:
        embedded = addr.sixtofour
    elif addr.teredo is not None:
        embedded = addr.teredo[1]
    if embedded is not None:
        return ipv4_blocked(embedded)
    if any(addr in net for net in BLOCKED_IPV6_NETWORKS):
        return True
    return addr not in GLOBAL_IPV6


def address_blocked(text: str) -> bool:
    try:
        addr = ipaddress.ip_address(text)
    except ValueError:
        return True
    if isinstance(addr, ipaddress.IPv4Address):
        return ipv4_blocked(addr)
    return ipv6_blocked(addr)


def is_internal_name(host: str) -> bool:
    host = host.lower()
    return (
        host == "localhost"
        or host.endswith(".localhost")
        or host.endswith(".local")
        or host.endswith(".home.arpa")
        or host == "metadata.google.internal"
    )


_resolution_cache: dict[str, bool] = {}


def host_blocked(host: str) -> bool:
    """True when any address the host resolves to is not public."""
    if host in _resolution_cache:
        return _resolution_cache[host]
    blocked = True
    try:
        infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
        addresses = {info[4][0] for info in infos}
        blocked = len(addresses) == 0 or any(address_blocked(a) for a in addresses)
    except (socket.gaierror, UnicodeError):
        blocked = True
    _resolution_cache[host] = blocked
    return blocked


def request_blocked(url: str) -> bool:
    parsed = urlparse(url)
    if parsed.scheme in ("data", "blob", "about"):
        return False
    if parsed.scheme not in ("http", "https"):
        return True
    if parsed.username or parsed.password:
        return True
    if parsed.port is not None and parsed.port not in (80, 443):
        return True
    host = parsed.hostname
    if not host:
        return True
    if is_internal_name(host):
        return True
    try:
        ipaddress.ip_address(host)
        return address_blocked(host)
    except ValueError:
        return host_blocked(host)


def guard_route(route) -> None:
    if request_blocked(route.request.url):
        route.abort("blockedbyclient")
    else:
        route.continue_()


MAX_RECORDED_REQUESTS = 500


def make_route_handler(record, target_host=None, custom_headers=None):
    """A route handler that enforces the address policy (unless the
    operator switched it off) and, when a record list is given, notes
    every request the browser makes with the decision it received.
    Caller headers ride only requests to the target host; on any other
    host they are stripped, so a page cannot leak them to third
    parties it embeds."""

    def handler(route) -> None:
        request = route.request
        blocked = False if ALLOW_PRIVATE else request_blocked(request.url)
        if record is not None and len(record) < MAX_RECORDED_REQUESTS:
            record.append(
                {
                    "url": request.url,
                    "resourceType": request.resource_type,
                    "decision": "blocked" if blocked else "allowed",
                    "method": request.method,
                }
            )
        if blocked:
            route.abort("blockedbyclient")
        elif custom_headers:
            headers = dict(request.headers)
            host = (urlparse(request.url).hostname or "").lower()
            if target_host and host == target_host:
                headers.update(custom_headers)
            else:
                for name in custom_headers:
                    headers.pop(name, None)
            route.continue_(headers=headers)
        else:
            route.continue_()

    return handler


def run_actions(page, actions):
    """Runs the caller's bounded action list in order. Every action is
    attempted even when an earlier one failed, and every outcome is
    reported, so a scrape never silently skips a step it was asked to
    perform."""
    results = []
    for action in actions:
        kind = action.get("type")
        try:
            if kind == "wait":
                page.wait_for_timeout(max(0, min(int(action.get("ms", 0)), 10000)))
            elif kind == "scroll":
                amount = max(-10000, min(int(action.get("amount", 600)), 10000))
                page.mouse.wheel(0, amount)
                page.wait_for_timeout(250)
            elif kind == "click":
                page.click(str(action.get("selector", "")), timeout=5000)
            elif kind == "type":
                page.fill(
                    str(action.get("selector", "")),
                    str(action.get("text", "")),
                    timeout=5000,
                )
            else:
                results.append(
                    {"type": str(kind), "ok": False, "error": "unknown action type"}
                )
                continue
            results.append({"type": kind, "ok": True})
        except Exception as exc:  # one failed action does not end the list
            results.append(
                {
                    "type": str(kind),
                    "ok": False,
                    "error": f"{type(exc).__name__}: {exc}"[:200],
                }
            )
    return results


def run_script(page, script):
    """Runs the caller's script inside the rendered page, capped by a
    promise race at the caller's timeout. A script stuck in a
    synchronous loop cannot be raced; the Node side's kill deadline is
    the backstop there. The outcome is reported without the code."""
    import time

    code = str(script.get("code", ""))[:8000]
    timeout_ms = max(50, min(int(script.get("timeoutMs", 2000)), 5000))
    started = time.monotonic()
    try:
        page.evaluate(
            """async ({ code, timeoutMs }) => {
              const nl = String.fromCharCode(10); const run = new Function("return (async () => {" + nl + code + nl + "})")();
              let timer;
              const limit = new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error("script timed out")), timeoutMs);
              });
              try { await Promise.race([run(), limit]); } finally { clearTimeout(timer); }
            }""",
            {"code": code, "timeoutMs": timeout_ms},
        )
        return {"ok": True, "durationMs": int((time.monotonic() - started) * 1000)}
    except Exception as exc:
        return {
            "ok": False,
            "error": f"{type(exc).__name__}: {exc}"[:200],
            "durationMs": int((time.monotonic() - started) * 1000),
        }


def wait_for(page, wait):
    """Waits for a selector or visible text, bounded by the caller's
    timeout. Returns whether the condition was met; a timeout is a
    fact to report, not a failed render."""
    timeout_ms = max(0, min(int(wait.get("timeoutMs", 10000)), 30000)) or 10000
    try:
        if wait.get("selector"):
            page.wait_for_selector(str(wait["selector"])[:500], timeout=timeout_ms)
        if wait.get("text"):
            page.wait_for_function(
                "t => document.body && document.body.innerText.includes(t)",
                arg=str(wait["text"])[:500],
                timeout=timeout_ms,
            )
        return True
    except Exception:
        return False


def inline_shadow_dom(page):
    """Copies open shadow-root content into the light DOM so the
    cleaner can read it. Closed roots stay closed; that is the page's
    choice and is not worked around."""
    try:
        page.evaluate(
            """() => {
              let budget = 500000;
              const walk = (root) => {
                for (const el of root.querySelectorAll("*")) {
                  if (budget <= 0) return;
                  if (el.shadowRoot) {
                    const holder = document.createElement("div");
                    holder.setAttribute("data-pageglean-shadow", "1");
                    holder.innerHTML = el.shadowRoot.innerHTML.slice(0, budget);
                    budget -= holder.innerHTML.length;
                    el.appendChild(holder);
                    walk(holder);
                  }
                }
              };
              walk(document);
            }"""
        )
    except Exception:
        pass


def inline_iframes(page):
    """Appends each frame's body content to the main document, capped
    per frame and in count, so one scrape reads the whole page the
    caller sees. Frames that refuse are skipped."""
    sections = []
    for frame in page.frames[1:11]:
        try:
            body = frame.evaluate("document.body ? document.body.innerHTML : ''")
        except Exception:
            continue
        if body:
            sections.append(str(body)[:200000])
    if not sections:
        return
    try:
        page.evaluate(
            """(sections) => {
              for (const html of sections) {
                const holder = document.createElement("div");
                holder.setAttribute("data-pageglean-iframe", "1");
                holder.innerHTML = html;
                document.body.appendChild(holder);
              }
            }""",
            sections,
        )
    except Exception:
        pass


def proxy_from_value(raw):
    if not raw:
        return None
    parsed = urlparse(str(raw))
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
    return proxy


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


DOWNLOAD_ALLOWED_TYPES = {
    "pdf", "txt", "md", "csv", "tsv", "json", "xml", "png", "jpg", "jpeg",
    "gif", "webp", "svg", "zip", "doc", "docx", "xls", "xlsx", "ppt",
    "pptx", "odt", "ods", "mp3", "wav", "ogg", "mp4", "webm",
}
# Refused whatever the caller allows: programs, scripts and HTML
# pages, none of which a capture should hand back as a file.
DOWNLOAD_BLOCKED_TYPES = {
    "exe", "dll", "bat", "cmd", "sh", "ps1", "msi", "dmg", "pkg", "deb",
    "rpm", "jar", "class", "com", "scr", "vbs", "js", "mjs", "html", "htm",
}
MAX_DOWNLOADS = 20


def safe_download_name(raw: str) -> str:
    name = os.path.basename(raw or "download")
    name = re.sub(r"[^A-Za-z0-9._-]", "_", name).lstrip(".")[:120]
    return name or "download"


def process_downloads(downloads, capture_options):
    """Applies the type and size guards to each download the page
    triggered. Kept files return as base64; refused ones return with
    the reason and no bytes. Files land in a temporary directory and
    are deleted either way; nothing is written to the data dir."""
    max_bytes = int(capture_options.get("maxBytes") or 10 * 1024 * 1024)
    allowed = capture_options.get("allowedTypes")
    if allowed:
        allowed_types = {str(item).lower().lstrip(".") for item in allowed}
        allowed_types &= DOWNLOAD_ALLOWED_TYPES
    else:
        allowed_types = DOWNLOAD_ALLOWED_TYPES
    total_cap = min(32 * 1024 * 1024, max_bytes * 4)
    kept_total = 0
    results = []
    for download in downloads[:MAX_DOWNLOADS]:
        filename = safe_download_name(download.suggested_filename)
        record = {"filename": filename, "url": download.url, "size": 0}
        extension = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
        if extension in DOWNLOAD_BLOCKED_TYPES or extension not in allowed_types:
            record["refusedReason"] = (
                f"Downloads of type .{extension or 'unknown'} are not returned. "
                "Ask for an allowed document, image or archive type instead."
            )
            try:
                download.cancel()
            except Exception:
                pass
            results.append(record)
            continue
        temp_path = None
        try:
            with tempfile.NamedTemporaryFile(delete=False) as handle:
                temp_path = handle.name
            download.save_as(temp_path)
            size = os.path.getsize(temp_path)
            record["size"] = size
            if size > max_bytes:
                record["refusedReason"] = (
                    f"The download is {size} bytes, over the {max_bytes} byte capture limit, "
                    "so its bytes were not returned."
                )
            elif kept_total + size > total_cap:
                record["refusedReason"] = (
                    "The downloads together are over the total capture limit, "
                    "so this one's bytes were not returned."
                )
            else:
                with open(temp_path, "rb") as handle:
                    record["data"] = base64.b64encode(handle.read()).decode("ascii")
                kept_total += size
        except Exception as exc:
            record["refusedReason"] = f"The download did not finish ({type(exc).__name__})."
        finally:
            if temp_path:
                try:
                    os.unlink(temp_path)
                except OSError:
                    pass
        results.append(record)
    return results


def main() -> int:
    if len(sys.argv) not in (4, 5):
        print(json.dumps({"error": "usage: render_page.py <url> <timeout_ms> <user_agent> [options_json]"}))
        return 1

    url = sys.argv[1]
    timeout_ms = int(sys.argv[2])
    user_agent = sys.argv[3]
    options = {}
    if len(sys.argv) == 5:
        try:
            options = json.loads(sys.argv[4])
        except ValueError:
            print(json.dumps({"error": "the options argument was not valid JSON"}))
            return 1
    actions = options.get("actions") or []
    want_screenshot = options.get("screenshot") is True
    want_visible_text = want_screenshot or options.get("visibleText") is True
    capture_network = options.get("captureNetwork") is True
    collect_requests = options.get("collectRequests") is True or capture_network
    engine = str(options.get("engine") or "chromium").lower()
    if engine not in ("chromium", "firefox", "webkit"):
        print(json.dumps({"error": f"unknown browser engine {engine!r}; use chromium, firefox or webkit"}))
        return 1
    cdp_endpoint = options.get("cdpEndpoint")
    capture_downloads = options.get("captureDownloads")
    warnings = []
    custom_headers = options.get("headers") or {}
    cookies = options.get("cookies") or []
    referer = options.get("referer")
    wait = options.get("waitFor")
    viewport = options.get("viewport")
    script = options.get("script")

    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print(json.dumps({"error": "Playwright is not installed for this Python. Install it with: pip install playwright, then run: playwright install chromium"}))
        return 1

    try:
        with sync_playwright() as playwright:
            # DNS over HTTPS is switched off in Chromium so the browser
            # resolves names through the same system resolver the
            # request check uses, instead of a second resolver whose
            # answers were never checked. The per-request check stays
            # the control either way.
            browser = None
            remote_browser = False
            try:
                if cdp_endpoint and engine == "chromium":
                    # A remote browser the operator configured. The
                    # context is ours and is closed after the render;
                    # the browser itself is left running.
                    browser = playwright.chromium.connect_over_cdp(str(cdp_endpoint))
                    remote_browser = True
                else:
                    if cdp_endpoint and engine != "chromium":
                        warnings.append(
                            "The configured remote CDP endpoint applies to Chromium only, "
                            f"so the {engine} render used a local browser."
                        )
                    launch_kwargs = {
                        "headless": True,
                        "proxy": proxy_from_value(options.get("proxy")) or proxy_from_env(url),
                    }
                    if engine == "chromium":
                        launch_kwargs["args"] = ["--dns-over-https-mode=off"]
                    browser = getattr(playwright, engine).launch(**launch_kwargs)
            except Exception as exc:
                if "Executable doesn't exist" in str(exc) or "executable doesn't exist" in str(exc):
                    print(json.dumps({
                        "error": (
                            f"The {engine} browser is not installed for this Playwright. "
                            f"Install it with: playwright install {engine}"
                        )
                    }))
                    return 1
                raise
            context = None
            try:
                context_kwargs = {
                    "user_agent": user_agent,
                    "accept_downloads": capture_downloads is not None,
                }
                if options.get("storageState"):
                    context_kwargs["storage_state"] = options["storageState"]
                if viewport:
                    context_kwargs["viewport"] = {
                        "width": max(200, min(int(viewport.get("width", 1280)), 3840)),
                        "height": max(200, min(int(viewport.get("height", 800)), 3840)),
                    }
                    if viewport.get("deviceScaleFactor"):
                        context_kwargs["device_scale_factor"] = float(
                            viewport["deviceScaleFactor"]
                        )
                    if viewport.get("isMobile") and engine == "chromium":
                        context_kwargs["is_mobile"] = True
                        context_kwargs["has_touch"] = True
                if options.get("locale"):
                    context_kwargs["locale"] = str(options["locale"])[:35]
                if options.get("timezoneId"):
                    context_kwargs["timezone_id"] = str(options["timezoneId"])[:64]
                context = browser.new_context(**context_kwargs)
                if cookies:
                    scheme = urlparse(url).scheme or "https"
                    context.add_cookies(
                        [
                            {
                                "name": str(cookie.get("name", "")),
                                "value": str(cookie.get("value", "")),
                                "url": f"{scheme}://{cookie.get('domain', '')}{cookie.get('path', '/')}",
                            }
                            for cookie in cookies[:32]
                            if cookie.get("name") and cookie.get("domain")
                        ]
                    )
                recorded = [] if collect_requests else None
                if not ALLOW_PRIVATE or collect_requests or custom_headers:
                    context.route(
                        "**/*",
                        make_route_handler(
                            recorded,
                            target_host=(urlparse(url).hostname or "").lower(),
                            custom_headers=custom_headers or None,
                        ),
                    )
                page = context.new_page()
                console_messages = []
                if options.get("captureConsole") is True:
                    def on_console(message):
                        if len(console_messages) < 200:
                            console_messages.append(
                                {"type": message.type, "text": message.text[:500]}
                            )

                    def on_page_error(error):
                        if len(console_messages) < 200:
                            console_messages.append(
                                {"type": "pageerror", "text": str(error)[:500]}
                            )

                    page.on("console", on_console)
                    page.on("pageerror", on_page_error)
                response_statuses = []
                if capture_network:
                    def on_response(response):
                        response_statuses.append(
                            (response.request.method, response.url, response.status)
                        )

                    page.on("response", on_response)
                downloads = []
                if capture_downloads is not None:
                    page.on("download", lambda download: downloads.append(download))
                goto_kwargs = {"wait_until": "networkidle", "timeout": timeout_ms}
                if referer:
                    goto_kwargs["referer"] = str(referer)[:4096]
                response = page.goto(url, **goto_kwargs)
                result = {
                    "status": response.status if response is not None else 0,
                    "finalUrl": page.url,
                }
                if actions:
                    result["actionResults"] = run_actions(page, actions)
                if script:
                    result["scriptResult"] = run_script(page, script)
                if wait:
                    result["waitSatisfied"] = wait_for(page, wait)
                if actions or script or wait:
                    # Actions and scripts can set off fresh loads; give
                    # the page a moment to settle before it is read.
                    try:
                        page.wait_for_load_state("networkidle", timeout=5000)
                    except Exception:
                        pass
                if options.get("includeShadowDom") is True:
                    inline_shadow_dom(page)
                if options.get("includeIframes") is True:
                    inline_iframes(page)
                result["html"] = page.content()
                result["engine"] = engine
                if want_screenshot:
                    result["screenshot"] = base64.b64encode(
                        page.screenshot(type="png")
                    ).decode("ascii")
                if options.get("fullPageScreenshot") is True:
                    try:
                        result["fullPageScreenshot"] = base64.b64encode(
                            page.screenshot(type="png", full_page=True)
                        ).decode("ascii")
                    except Exception as exc:
                        warnings.append(
                            f"The full-page screenshot could not be taken ({type(exc).__name__})."
                        )
                if options.get("capturePdf") is True:
                    if engine != "chromium":
                        warnings.append(
                            f"Page PDF capture needs Chromium; the {engine} render returned no PDF."
                        )
                    else:
                        try:
                            result["pdf"] = base64.b64encode(
                                page.pdf(print_background=True)
                            ).decode("ascii")
                        except Exception as exc:
                            warnings.append(
                                f"The page PDF could not be captured ({type(exc).__name__})."
                            )
                if options.get("captureMhtml") is True:
                    if engine != "chromium":
                        warnings.append(
                            f"MHTML capture needs Chromium; the {engine} render returned no MHTML."
                        )
                    else:
                        try:
                            session = context.new_cdp_session(page)
                            snapshot = session.send(
                                "Page.captureSnapshot", {"format": "mhtml"}
                            )
                            result["mhtml"] = base64.b64encode(
                                snapshot["data"].encode("utf-8")
                            ).decode("ascii")
                        except Exception as exc:
                            warnings.append(
                                f"The page MHTML could not be captured ({type(exc).__name__})."
                            )
                if want_visible_text:
                    try:
                        result["visibleText"] = page.inner_text("body")
                    except Exception:
                        result["visibleText"] = ""
                if options.get("captureConsole") is True:
                    result["consoleMessages"] = console_messages
                if capture_downloads is not None:
                    if actions and not downloads:
                        # A click can set a download off after the
                        # page settles; give the event a short window
                        # to arrive before reading the list, so a slow
                        # machine does not lose the download.
                        try:
                            downloads.append(
                                page.wait_for_event("download", timeout=2000)
                            )
                        except Exception:
                            pass
                    result["downloads"] = process_downloads(downloads, capture_downloads)
                if recorded is not None:
                    if capture_network and response_statuses:
                        # Pair each response status with the earliest
                        # recorded request for the same method and
                        # address that has none yet.
                        pending = list(response_statuses)
                        for record in recorded:
                            for index, (method, response_url, status) in enumerate(pending):
                                if method == record.get("method") and response_url == record["url"]:
                                    record["status"] = status
                                    del pending[index]
                                    break
                    result["requests"] = recorded
                if options.get("returnStorageState") is True:
                    try:
                        result["storageState"] = context.storage_state()
                    except Exception as exc:
                        warnings.append(
                            f"The browser profile state could not be read back ({type(exc).__name__})."
                        )
                if warnings:
                    result["warnings"] = warnings
            finally:
                if context is not None:
                    try:
                        context.close()
                    except Exception:
                        pass
                if browser is not None and not remote_browser:
                    browser.close()
    except Exception as exc:  # one JSON line either way; the caller decides
        print(json.dumps({"error": f"{type(exc).__name__}: {exc}"}))
        return 1

    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
