#!/usr/bin/env python3
"""Render one page in headless Chromium and print the result as JSON.

Usage: render_page.py <url> <timeout_ms> <user_agent> [options_json]

The optional options argument is one JSON object:
  {"actions": [...], "screenshot": bool, "visibleText": bool,
   "collectRequests": bool}
Actions are a bounded list the caller chose from a fixed set (wait,
scroll, click by selector, type into a selector); each runs in order
before the page is read, and each one's outcome is reported. No
caller-supplied script is ever run. Downloads are refused at the
context level, so an action or a page cannot pull a file down.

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

import ipaddress
import json
import os
import socket
import sys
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


def make_route_handler(record):
    """A route handler that enforces the address policy (unless the
    operator switched it off) and, when a record list is given, notes
    every request the browser makes with the decision it received."""

    def handler(route) -> None:
        request = route.request
        blocked = False if ALLOW_PRIVATE else request_blocked(request.url)
        if record is not None and len(record) < MAX_RECORDED_REQUESTS:
            record.append(
                {
                    "url": request.url,
                    "resourceType": request.resource_type,
                    "decision": "blocked" if blocked else "allowed",
                }
            )
        if blocked:
            route.abort("blockedbyclient")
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
    collect_requests = options.get("collectRequests") is True

    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print(json.dumps({"error": "Playwright is not installed for this Python. Install it with: pip install playwright, then run: playwright install chromium"}))
        return 1

    try:
        with sync_playwright() as playwright:
            # DNS over HTTPS is switched off so the browser resolves names
            # through the same system resolver the request check uses,
            # instead of a second resolver whose answers were never
            # checked. The per-request check stays the control either way.
            browser = playwright.chromium.launch(
                headless=True,
                proxy=proxy_from_env(url),
                args=["--dns-over-https-mode=off"],
            )
            try:
                context = browser.new_context(user_agent=user_agent, accept_downloads=False)
                recorded = [] if collect_requests else None
                if not ALLOW_PRIVATE or collect_requests:
                    context.route("**/*", make_route_handler(recorded))
                page = context.new_page()
                response = page.goto(url, wait_until="networkidle", timeout=timeout_ms)
                result = {
                    "status": response.status if response is not None else 0,
                    "finalUrl": page.url,
                }
                if actions:
                    result["actionResults"] = run_actions(page, actions)
                    # Actions can set off fresh loads; give the page a
                    # moment to settle before it is read.
                    try:
                        page.wait_for_load_state("networkidle", timeout=5000)
                    except Exception:
                        pass
                result["html"] = page.content()
                if want_screenshot:
                    import base64

                    result["screenshot"] = base64.b64encode(
                        page.screenshot(type="png")
                    ).decode("ascii")
                if want_visible_text:
                    try:
                        result["visibleText"] = page.inner_text("body")
                    except Exception:
                        result["visibleText"] = ""
                if recorded is not None:
                    result["requests"] = recorded
            finally:
                browser.close()
    except Exception as exc:  # one JSON line either way; the caller decides
        print(json.dumps({"error": f"{type(exc).__name__}: {exc}"}))
        return 1

    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
