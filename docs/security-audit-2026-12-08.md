# PageGlean security audit, 8 December 2026

Audit of PageGlean v0.1 against the PageGlean Security Standard (OWASP ASVS 5.0.0 Level 2, OWASP Top 10:2025, OWASP API Security Top 10 2023). Method: every finding below was demonstrated against the running service or the code path before it was fixed, then fixed at the source and retested. Suspicion alone was never coded against. The full test suite grew from 67 tests to 119, with a regression test for every fix.

## Audit record

| Field | Value |
| --- | --- |
| Git commit audited | f919e94 (v0.1, "Add Docker packaging") |
| Fix commits | Local commits on top of f919e94, listed per finding. Not pushed; the maintainer deploys. |
| Lockfile | package-lock.json, SHA-256 begins cf9bdf32b287fc0a, 206 packages, all with integrity hashes |
| Deployed image digest | None. The audit machine has no Docker and no image was built. Recorded as such, not estimated. |
| Docker version | None. Docker is not installed on the audit machine. All Docker runtime items are marked Unverified; only file level review was possible. |
| Host | Linux VM, Node 24.22.1, tests run as root in a sandbox with an HTTP egress proxy |
| Base under test | The service run locally from the audited tree (ports 3210 and ephemeral test ports), plus the guard, fetcher and browser helper exercised directly |
| Environment note | This machine's DNS answers public names with placeholder addresses from 198.18.0.0/15 (a fake IP proxy setup), and loopback UDP is not delivered in the audit sandbox. Both facts shaped two test methods below and are stated where they matter. |

## Release decision

**Pass with dated exceptions.**

No release blocker from Section 1 or Section 3 of the standard remains open. The internal canary used in testing is not reachable through the API, the fetcher, or the browser path after the fixes. Twelve checklist items are marked Fail; every one carries a dated exception with an owner, a reason, and a compensating control in the exceptions table. Thirteen items are Unverified, each with the reason it could not be tested here.

## Counts

266 checklist items, counted line by line from the standard.

| Section | Items | Pass | Fail | Not applicable | Unverified |
| --- | --- | --- | --- | --- | --- |
| 1. Audit basis and release rule | 8 | 7 | 0 | 0 | 1 |
| 2. OWASP risk map | 6 | 5 | 0 | 1 | 0 |
| 3. SSRF standard | 66 | 55 | 3 | 7 | 1 |
| 4. ASVS essentials for the API | 67 | 37 | 2 | 28 | 0 |
| 5. HTTP security headers | 27 | 23 | 0 | 4 | 0 |
| 6. Dependency and supply chain | 26 | 11 | 6 | 5 | 4 |
| 7. Docker and container hardening | 28 | 21 | 0 | 3 | 4 |
| 8. Secrets and configuration | 23 | 13 | 1 | 8 | 1 |
| 9. What changed in 2025 and 2026 | 8 | 6 | 0 | 1 | 1 |
| 10. Audit result format | 7 | 7 | 0 | 0 | 0 |
| **Total** | **266** | **185** | **12** | **57** | **12** |

Not applicable marks are mostly Section 4.1 and 4.2 (the `pg-` API key and ownership rules; v0.1 has no keys, accounts, jobs, or stored objects) and Section 3.7 (network layer rules written for a multi container deployment; v0.1 ships one container). They are summarised under "Not applicable" below.

## Findings, evidence, fixes, retests

### F1. DNS rebinding: the fetcher connected to addresses the guard never validated

- Standard: 3.4. OWASP: A01, API7. CWE-918, CWE-441.
- Component: src/guard/checkUrl.ts, src/net/httpClient.ts.
- Evidence (pre-fix): the guard resolved a hostname, checked the answers, and threw the addresses away; the HTTP client resolved the name again on its own. Proof used a resolver split, because loopback UDP is not delivered in this sandbox and a live rebinding DNS server could not be run here: the guard's resolver (node:dns/promises) was mocked to answer the public address 93.184.216.34 for the name `localhost`, while the system resolver the fetcher uses maps that name to 127.0.0.1, where a canary server listened on port 8899. The fetch returned HTTP 200 with the canary body ("CANARY INTERNAL PAGE") and the canary logged the hit. The validated answer and the connected address were different addresses from different lookups, which is the rebinding fault in full.
- Fix: validation now returns the validated address set, and direct connections use an undici dispatcher whose connector resolves only to those addresses. The hostname is untouched, so the Host header, TLS server name, and certificate verification still use the real name. When a proxy is configured the proxy resolves the name itself; that hop cannot be bound and the README says so.
- Retest: the same canary test now fails the fetch and the canary records zero hits. It is a committed regression test (tests/security-fetch.test.ts). The live check still scrapes five public sites successfully.

### F2. The browser renderer applied no address policy to its own requests

- Standard: 3.6. OWASP: A01, API7. CWE-918.
- Component: tools/render_page.py.
- Evidence (pre-fix): a fixture page with almost no static text (so the scrape escalated to the browser) ran a script that fetched a second loopback URL the guard had never seen as a target. The rendered markdown returned to the caller contained that URL's body, marker CANARY-MARKER-4417. The helper had no request interception at all.
- Fix: the helper now intercepts every request (navigations, redirects, subresources) and applies the same policy as the Node guard: scheme, credentials, ports, internal names, and classification of every resolved address, with the IPv6 rules mirrored in Python, including mapped, NAT64, 6to4, Teredo, and compatible forms. DNS over HTTPS is switched off in Chromium so the browser uses the same system resolver the check uses. The Node side passes the two policy switches (private allowed, benchmarking allowed) to the helper.
- Retest: with the policy on, the same attacker page renders nothing of the canary and the canary is not hit; with the operator's private switch on, the page renders as before. A parity test checks the Python classifier against the address forms in the Node test set.
- Residual, recorded as an exception: Chromium resolves a name again when it connects, so the browser cannot be pinned to the checked addresses the way the plain fetcher is. The check runs per request and fails closed, which shrinks the window; it does not close it. The README's Limits section states this.

### F3. Translated and special IPv6 forms were classified by their outer text

- Standard: 3.3. OWASP: A01, API7. CWE-918.
- Component: src/guard/ipRules.ts.
- Evidence (pre-fix), each address run through the classifier and, where noted, through the full URL check with a public DNS answer: `64:ff9b::a9fe:a9fe` (NAT64 form of 169.254.169.254) allowed; `64:ff9b::7f00:1` (127.0.0.1) allowed; `100::1` and `100:0:0:0::1` (discard-only range) allowed; `::7f00:1` and `0:0:0:0:0:0:7f00:1` (IPv4-compatible 127.0.0.1) allowed end to end; `2002:7f00:1::1` (6to4 embedding 127.0.0.1) allowed.
- Fix: the classifier now parses IPv6 properly and judges translated forms by the address they reach: IPv4-mapped, IPv4-compatible, NAT64 well-known (translated), NAT64 local-use (blocked outright), 6to4, and Teredo. It also blocks 100::/64 and 3fff::/20, and requires what is left to sit in the global unicast range 2000::/3, so an unlisted special range fails closed instead of slipping through a short deny list.
- Retest: every form above is blocked, and public translated forms (for example `64:ff9b::808:808`, the NAT64 form of 8.8.8.8) still pass. Covered by tests/ipRules.test.ts.

### F4. 198.18.0.0/15 was allowed by default

- Standard: 3.3 (the range is in the minimum fail set). OWASP: A01, API7. CWE-918.
- Component: src/guard/ipRules.ts, src/config.ts.
- Evidence (pre-fix): the classifier deliberately did not block the benchmarking range, because this machine's DNS returns its addresses for public hosts; a live scrape depended on that gap.
- Fix: the range is blocked by default like every other special range. The exception moved into an explicit opt-in, PAGEGLEAN_ALLOW_BENCHMARKING=1, documented in the README's configuration table and logged as a warning at startup. It is an operator setting only; no request can turn it on.
- Retest: blocked by default and allowed with the opt-in, in tests at both the classifier and URL level. The live check was run with the opt-in on this machine and scraped all five public pages, so the fake IP environment keeps working through the documented switch.

### F5. URL policy gaps: credentials, ports, internal names, parser tricks

- Standard: 3.2, 3.3. OWASP: A01, API7, API8. CWE-918, CWE-441.
- Component: src/guard/checkUrl.ts.
- Evidence (pre-fix), each through the full URL check with a public DNS answer: `http://user:pass@public.example/` allowed; ports 8080 and 22 allowed; `localhost`, `printer.local`, and `metadata.google.internal` allowed when their DNS answers were public; a backslash form (`http://example.com\@127.0.0.1/`) and a URL with an embedded tab allowed, because the parser silently repairs both.
- Fix: the guard now rejects credentials in the URL, any port other than 80 and 443, the internal names (localhost, *.localhost, *.local, *.home.arpa, metadata.google.internal), any raw input containing whitespace, control characters, or backslashes before parsing, percent encoded hosts, single-label hostnames (which depend on resolver search domains), and URLs over 8192 characters. A trailing dot is handled by one written rule: the parser's form is the value resolved, checked, and connected to. The cloud metadata addresses named in the standard (169.254.169.254, 169.254.170.2, 169.254.170.23, fd00:ec2::254) are covered by the blocked ranges 169.254.0.0/16 and fc00::/7.
- Retest: each form is covered by a named test in tests/checkUrl.test.ts. Hex, octal, and integer IPv4 forms (0x7f.1, 0177.0.0.1, 2130706433, 0) were checked and were already blocked before the fix, because the parser canonicalises them to dotted IPv4 and classification catches them; they are regression tests now.

### F6. Blocked errors revealed the resolved address

- Standard: 3.8, API3. OWASP: A01, A02. CWE-918, CWE-209.
- Component: src/guard/checkUrl.ts.
- Evidence (pre-fix): POST /api/scrape with `{"url":"http://localhost:3210/health"}` answered BLOCKED_ADDRESS with the message "This URL resolves to ::1, a private or reserved network address". The caller supplied a name; the service disclosed what it resolved to. That is a probing oracle for internal networks.
- Fix: every blocked destination returns one generic message with no resolved address, no DNS answer, and no internal hostname. Which rule fired (port, internal name, address classification) and the redirect hop are recorded on the error object for the server log only.
- Retest: the same request now returns the generic message; a test asserts the resolved address never appears in a blocked error message, and the API test asserts the response body for a name based block contains neither ::1 nor 127.0.0.1.

### F7. No security headers anywhere

- Standard: Section 5. OWASP: A02, API8. CWE-693.
- Component: src/app.ts, public/ (playground).
- Evidence (pre-fix): responses from /, /health, the API, and error paths carried no Content-Security-Policy, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Permissions-Policy, cross-origin policies, or Cache-Control: no-store; the page was served with Cache-Control: public, max-age=0. X-Powered-By was correctly absent.
- Fix: a header middleware sets the standard's values on every response, errors included. The playground page gets the standard's CSP target (with base-uri 'none', which is stricter than the target's 'self'); API and health responses get `Content-Security-Policy: default-src 'none'; sandbox`, `Cache-Control: no-store`, and `Cross-Origin-Resource-Policy: same-origin`. To make the page policy possible, the playground's inline style and script moved into public/styles.css and public/app.js. HSTS is sent on all responses and takes effect behind a TLS terminator.
- Retest: tests assert the full header set separately on the page, a static asset, /health, an API error, and the JSON 404, and that no CORS allowance is emitted. The upgrade-insecure-requests token is not sent: the shipped deployment is plain HTTP behind an operator's terminator, and the token would break the local HTTP deployment; the standard makes it conditional on an all-HTTPS surface.

### F8. Oversized request bodies produced a 500 with internal detail, and the limit was twice the standard

- Standard: 4.3, 4.5. OWASP: A02, A10, API4. CWE-209, CWE-400.
- Component: src/app.ts.
- Evidence (pre-fix): a 100 KB JSON body answered HTTP 500, code INTERNAL, with the body parser's own words "request entity too large" inside the message. A 40 KB body was accepted, against the standard's 32 KiB cap.
- Fix: the JSON limit is 32 KB, and the error handler maps the parser's too-large signal to a clean 413 with a plain message. Malformed JSON stays a generic 400.
- Retest: a test posts a body over 32 KB and asserts 413, the PAYLOAD_TOO_LARGE code, and that the parser's wording does not appear. Verified again by hand against the running server after the fix.

### F9. Response size limits were enforced only after a full download

- Standard: 4.6, API4, API10. OWASP: A06. CWE-400.
- Component: src/net/httpClient.ts.
- Evidence (pre-fix): a fixture endpoint streaming 8 MiB in chunks with no content-length, against a 1 MiB limit: the server managed to write all 8,388,608 bytes before the client rejected the body, because the body was read into a string first and measured second. A gzip response expanding to 8 MiB was likewise decompressed in full before the same check fired.
- Fix: the body is read as a stream and counted as it arrives, after decompression, and the read is cancelled the moment the count passes the limit.
- Retest: the chunked test now rejects with the size error and the server writes under 4 MiB of the 8 MiB (it stops when the client cancels); the gzip test rejects by expanded size. Both are committed tests.

### F10. Redirect chains were bounded per hop, not by one deadline; body read errors escaped as 500s

- Standard: 4.6, 4.5, A10. OWASP: A06, A10. CWE-400, CWE-209.
- Component: src/net/httpClient.ts, src/app.ts.
- Evidence (pre-fix): two redirect hops of 900 ms each, with the fetch timeout set to 1200 ms, completed successfully in 1809 ms, because each hop got its own fresh timeout. Separately, a target that dripped one byte at a time made the API answer HTTP 500 with the platform's raw message "The operation was aborted due to timeout" in the body, because errors from reading the body were never wrapped by the fetcher and fell into the 500 handler, which printed internal detail.
- Fix: one deadline is computed when a fetch starts and shared by every hop and the body read; the remaining time is what each hop gets. Every fetch and read error is classified inside the fetcher into a plain timeout or a plain fetch failure; platform error text, which can contain internal addresses and ports, never reaches a caller. The 500 handler itself no longer includes internal detail either: it returns a generic message and the request ID, and writes the real error to the server log.
- Retest: the slow chain now fails at about 1200 ms with the timeout message; the drip target now produces a 502 with the plain timeout message and no platform wording. Both are committed tests.

### F11. No inbound rate limit and no concurrency bound on the API

- Standard: 4.6, API4, API6. OWASP: A06. CWE-400, CWE-770.
- Component: src/app.ts, src/security/inbound.ts, src/config.ts.
- Evidence (pre-fix): 20 concurrent scrape requests against a slow fixture were all in flight at the target at once (the fixture recorded a maximum concurrency of 20), and no request was ever answered 429. The only limiter in the service spaced outbound requests per target host; nothing bounded what callers could do to the service.
- Fix: a per source address rate limit (default 60 requests per minute) and a global in-flight scrape cap (default 8) now run before validation, so blocked and failed attempts consume budget too. Both answer 429 with Retry-After. Callers are keyed by the socket address; Express `trust proxy` is not set, so forwarding headers cannot choose a caller's identity. Both limits are configurable (PAGEGLEAN_RATE_LIMIT_MAX, PAGEGLEAN_RATE_LIMIT_WINDOW_MS, PAGEGLEAN_MAX_CONCURRENT_SCRAPES).
- Retest: a test with a limit of 3 gets three answers then a 429 with a positive Retry-After; a test with a cap of 2 against the slow fixture gets exactly 2 successes and 4 refusals, and the fixture never sees more than 2 concurrent requests.
- Partial, recorded as an exception: blocked and browser scrapes do not yet have stricter separate tiers; they consume the same budget. Tiered limits belong with the per key limits of the API key phase.

### F12. A hung renderer process was never killed

- Standard: 3.6, 4.6. OWASP: A06. CWE-400.
- Component: src/render/browserEngine.ts.
- Evidence (pre-fix): with the browser timeout configured at 1000 ms and the renderer pointed at a script that sleeps for 120 seconds, the scrape promise was still pending after 8000 ms. The Python helper had its own page timeout, but nothing on the Node side bounded the child process.
- Fix: the child is killed with SIGKILL when the page budget plus a startup grace period (15 seconds by default) passes, and helper output is capped at 32 MB with the same kill.
- Retest: the sleeper test now rejects with a plain RENDER_FAILED message well inside 10 seconds.

### F13. Wrong methods and unknown routes fell through to the framework default

- Standard: 4.2, API8, API9. OWASP: A02.
- Component: src/app.ts.
- Evidence (pre-fix): GET /api/scrape answered Express's default HTML 404 page, with no JSON shape and no security headers; unknown routes answered the same page.
- Fix: /api/scrape and /health answer 405 with an Allow header for other methods, and every unmatched route answers a JSON 404 in the standard error shape. The route inventory of the running app is: GET / (playground), GET /styles.css, GET /app.js, GET /health, POST /api/scrape. Nothing else is served.
- Retest: tests assert 405 with Allow for both routes and the JSON 404 shape with headers.

### F14. /health disclosed the version; errors carried no correlation ID; there was no security logging

- Standard: 4.2, 4.5. OWASP: A02, A09. CWE-200, CWE-778.
- Component: src/app.ts, src/security/log.ts.
- Evidence (pre-fix): GET /health returned {"ok": true, "version": "0.1.0"} to any caller. Error bodies had no request identifier. The service wrote no structured logs of any kind, so an SSRF block left no record.
- Fix: /health returns liveness only, {"ok": true}. Every error body carries a request ID that matches the X-Request-Id header. Structured JSON log lines now record request completion (method, path without query string, status, duration, source address) and the security events ssrf_blocked (with target host, rule, classification, and redirect hop), rate_limited, concurrency_limited, body_too_large, validation_failed, scrape_failed, and server_error. Values are JSON encoded, so a hostile hostname cannot forge a log line. Bodies, query strings, and credentials are never logged.
- Retest: the health test asserts the response has exactly one key; the API test asserts the error body's request ID equals the header; the log lines were read back from a running server during the audit and match the shapes above.
- Partial, recorded as an exception: there is no alerting. No alert infrastructure exists in v0.1; the structured events are the compensating control an operator can alert on.

### F15. Request bodies accepted unknown fields silently

- Standard: 4.3, API3. OWASP: A02.
- Component: src/app.ts.
- Evidence (pre-fix): a body carrying extra fields, including `__proto__` and a caller supplied `allowPrivate`, was accepted and the extra fields silently dropped. The injected fields had no effect (checked: a loopback URL stayed blocked, and Object.prototype was unchanged after pollution attempts), but the standard requires unknown fields to fail or be ignored by a written rule, and silent dropping is how a future internal field becomes settable by accident.
- Fix: the request schema is strict. Unknown fields fail with a 400 that names the field. Prototype pollution attempts are refused by the same rule, and a regression test proves the process state is unchanged afterwards.
- Retest: tests cover the extra field refusal, the allowPrivate injection attempt, and the pollution payloads.

### F16. Docker files ran as root and set no runtime limits

- Standard: Section 7, 6.3. OWASP: A02, A03.
- Component: Dockerfile, docker-compose.yml, .dockerignore (new).
- Evidence (pre-fix), file level: no USER directive (the container ran as root), no HEALTHCHECK, the base image referenced by tag only, and the Compose file set no capability drops, no no-new-privileges, no read-only filesystem, and no CPU, memory, or process limits, with `restart: unless-stopped`. There was no .dockerignore, so the build context included the Git directory and any local environment files.
- Fix: the runtime stage copies files with node ownership and runs as USER node; a HEALTHCHECK calls /health without external network; Compose sets user node, cap_drop ALL, no-new-privileges, a read-only root filesystem with a size-limited tmpfs at /tmp (the browser needs writable temporary space), memory, CPU, process, and file descriptor limits, and `restart: "on-failure:3"`. A .dockerignore excludes .git, environment files, node_modules, dist, coverage, logs, docs, tests, and scripts. .gitignore gained .env.*, key and certificate patterns, and coverage/.
- Retest: file level only. Docker is not installed on the audit machine, so no image was built and no runtime behaviour is claimed. Every runtime item in Section 7 is marked Unverified, and the base image digest pin is an open exception: the registry lookup needed to obtain the digest could not be completed in this environment.

## Checked and cleared

These were tested and passed before any fix, and are regression covered now:

- Hex, octal, and integer IPv4 forms (0x7f.1, 0177.0.0.1, 2130706433, 0) are blocked: the URL parser canonicalises them to dotted IPv4 and classification catches them.
- IPv4-mapped IPv6 forms of private addresses (::ffff:127.0.0.1, ::ffff:0a00:1) are blocked.
- A hostname whose DNS answers mix public and private addresses is blocked as a whole.
- CORS: a cross-origin POST receives no Access-Control-Allow-Origin. Denied by default.
- Malformed JSON and wrong content types return a generic 400.
- Prototype pollution: `__proto__`, `constructor`, and `prototype` keys in bodies and query strings did not pollute Object.prototype (now also refused by the strict schema).
- Caller supplied fields cannot change server behaviour: an `allowPrivate` field in the body left a loopback URL blocked (now refused outright by F15).
- XXE and hostile HTML: a fixture page carrying an XXE doctype and entity references was extracted without reading any local file and without executing anything; the converter (cheerio in HTML mode plus turndown) treats page content as data. The playground inserts all fetched content with textContent and DOM construction, never as markup, and the CSP in F7 is a second layer behind that.
- TLS: no certificate bypass exists anywhere in the source or the helper (searched for rejectUnauthorized and equivalents: none).
- Secrets: the working tree and the full Git history were scanned. No real secret appears anywhere. The only matches were a `file:///etc/passwd` string inside a test case and the helper reading the operator's own proxy credentials from environment variables, which is its documented job. No .env file appears in any commit.
- Redirect hops are revalidated with the full policy, and the binding in F1 covers every hop, so a redirect to a private address fails the same way a direct one does.
- robots.txt fetches go through the same guarded fetcher as page fetches; a robots fetch failure is treated as "no restriction" for the crawl decision, but the page fetch itself stays guarded, so the failure opens nothing.

## Dependency triage

`npm audit` cannot run in this environment: the registry audit endpoint answers 403 through the egress proxy (policy zz_managed_internal_spaces_package_registries). Triage was done through the OSV API instead, querying every locked package. `npm audit signatures` was attempted and produced no result through the same blocked path; it is recorded as Unverified, not passed.

Production dependencies (92 unique name and version pairs):

- zod 3.25.76: GHSA-mrhx-c7xc-m3w5 (CVE-2023-54404), memory exhaustion when validating oversized constrained collections. Not reachable in PageGlean: the only schema validates one string field, there is no array or collection schema anywhere, and request bodies are capped at 32 KB. Recorded as a dated exception; revisit at the next zod upgrade.
- No other production advisories.

Development dependencies (113 pairs), none of which ship in the production image (`npm ci --omit=dev`):

- vitest 3.2.7 and @vitest/mocker 3.2.7: GHSA-82fw-gwwq-j7x9 (path traversal and arbitrary file read through the mocker, fixed in vitest 4.1.11) and GHSA-qxg6-89mg-rqv8 (code injection through unauthenticated mock registration). Both need the Vitest API or UI server; this project only ever runs `vitest run`, which starts neither.
- tinypool 1.1.1: GHSA-5gmw-xhrv-c9v3 and GHSA-85c8-ppgw-ccpr (a prototype pollution gadget leading to code execution, fixed in tinypool 2.1.1). The gadget needs attacker controlled worker options; the worker options here come from the repository's own configuration.
- There is no CI in this repository yet, so none of these run anywhere but a developer machine. Recorded as a dated exception; revisit at the next development dependency refresh.

## Exceptions (dated)

Owner for all exceptions: the repository owner. An exception that passes its expiry without review fails the next audit.

| # | Item | Reason | Compensating control | Expiry |
| --- | --- | --- | --- | --- |
| E1 | 3.6: the browser cannot be pinned to the checked addresses (F2 residual) | Chromium resolves at connect time; Playwright cannot pin a connection to a validated address | Every request is checked before it is sent and fails closed; DNS over HTTPS is off so the browser uses the checked resolver | Review at the multi container phase, or 2027-06-30 |
| E2 | 3.6: the browser runs as a child process in the same container, not a separate worker container | v0.1 ships as one container by design (web version with Docker support) | Separate process, fresh browser context per render, no stored profile, no credentials, container runs as a non-root user | At the multi container phase, or 2027-06-30 |
| E3 | 3.8 and 4.5: no alerting on repeated SSRF blocks or other security events | No alert infrastructure exists in v0.1 | Structured security events are logged in a form an operator can alert on; rate limits throttle repeats | At the API key phase, or 2027-03-31 |
| E4 | 4.6: no stricter rate tiers for blocked or browser traffic | Tiered limits are designed with per key limits | Blocked and failed attempts consume the same rate and concurrency budget as successful scrapes | At the API key phase, or 2027-03-31 |
| E5 | 6.1: dependency install scripts are not individually reviewed or disabled | Small, mainstream, lockfile pinned dependency set | Installs for the image run `npm ci` in a build stage; the lockfile records integrity hashes for every package | Before the next release, or 2027-01-31 |
| E6 | 6.2: no SBOM. The Dependabot part of this item closed on 2026-12-08: the configuration is committed, and its update runs and pull requests are appearing | No SBOM is generated for a release yet | Dependabot watches npm, the Docker base image and the pinned GitHub Actions weekly; dependency changes are also reviewed by hand against the lockfile; this audit's OSV triage is the current record | Before the next release, or 2027-01-31 |
| E7 | 6.2 and 6.3: the base image is not pinned by digest | The Docker Hub registry lookup needed to obtain the digest awaits the repository owner's own approval; it has not been retried | The reference is the official node:24-bookworm-slim tag; the pin is a one line change once the digest is in hand | Before the next release, or 2027-01-31 |
| E8 | 6.3: Chromium ships in the same image as the API | Single container design for v0.1, as in E2 | The helper is a separate process with no credentials and a fresh profile per render | At the multi container phase, or 2027-06-30 |
| E9 | 8.3: invalid configuration values fall back to defaults instead of stopping the process | The fallback values are the safe defaults, so a malformed value cannot weaken a control | Safe defaults for every security relevant setting; the two guard weakening switches log a warning at startup | At the API key phase, or 2027-03-31 |
| E10 | 6.1: zod advisory GHSA-mrhx-c7xc-m3w5 remains in the lockfile | The vulnerable code path is not reachable (see dependency triage) | No collection schemas exist; request bodies are capped at 32 KB | At the next zod upgrade, or 2027-06-30 |
| E11 | 6.1: vitest and tinypool advisories remain in development dependencies | The vulnerable code paths are not reachable (see dependency triage) | Development dependencies are excluded from the production image; no CI runs them | At the next development dependency refresh, or 2027-02-28 |
| E12 | 3.3: 198.18.0.0/15 can be allowed by the operator switch PAGEGLEAN_ALLOW_BENCHMARKING | Some development networks answer public names with placeholder addresses from this range; without the switch nothing public can be fetched there | Blocked by default; the switch is operator only, documented, and warned about at startup | While the fake IP development environment is in use; review 2027-06-30 |

Follow-up, 2026-12-08: the repository now has a Docker workflow in CI. On every push to main it builds the image on a GitHub runner, starts the container, and checks the health endpoint, the playground page and a live scrape before publishing the image to GHCR as ghcr.io/abhisheklang/pageglean. The first fully green run was 48040096640 on commit 425542b; the published digest of the latest tag from that run is sha256:70d22847d5741eb754941d564882a1656e163ccb482c51b2dc199ae9253e9c57. This exercises the Section 7 file level fixes in a real build. The runtime items listed as Unverified below stay unverified: a CI smoke test is not the Section 7 runtime audit.

Follow-up, 2026-12-08 (Phase D, the API platform): two exceptions reached their "at the API key phase" date and are implemented. E4: tiered rate limits now run on top of the per-source limits, with separate per-minute tiers for blocked-address attempts (PAGEGLEAN_BLOCKED_LIMIT_MAX, default 10), browser-rendered scrapes (PAGEGLEAN_BROWSER_LIMIT_MAX, default 10) and failed API key presentations (PAGEGLEAN_AUTH_FAIL_LIMIT_MAX, default 20), proven in tests/tiers.test.ts. E9: every PAGEGLEAN_ value and PORT is validated at startup; an invalid value stops the server with one plain line naming the variable and the accepted values, proven in tests/config.test.ts including process-level startup tests. Both are marked implemented here; the formal close of E4 and E9 is left to the closing audit in Phase F, which re-tests them against the standard. The same phase implemented the Section 2 key requirements the standard sets (pg- keys with salted-hash storage, scopes, rotation, per-key metering and quotas, and the dashboard session rules), which the Phase F audit will verify item by item.

Follow-up, 2026-12-08 (Phase F, the closing audit): the full checklist in SECURITY-STANDARD.md was re-checked against the current tree. Items previously passed were re-verified through their test suites (the full suite is green: 371 tests, including the security, fetch, tiers, config, keys and playground suites); the surface added since the Phase D follow-up was reviewed item by item. Findings and closures:

- E4 is closed. The tiered limits described in the Phase D follow-up are in place and proven by tests/tiers.test.ts in the green suite.
- E9 is closed. Startup validation of every PAGEGLEAN_ value and PORT is in place and proven by tests/config.test.ts, including the process-level startup tests.
- E6 is closed. Both halves have landed: Dependabot is configured and its pull requests are being processed (six were handled in this pass, below), and the Docker workflow attaches an SBOM to the published image (the build-push step carries `sbom: true`).
- E10 is closed. zod was upgraded to 4.6.7 in this pass; OSV reports no vulnerabilities for zod 4.6.7, so GHSA-mrhx-c7xc-m3w5 no longer applies to the lockfile. The upgrade needed two call-site adjustments (`required_error` became `error`) and four `z.unknown()` fields made explicitly optional, because zod 4 requires such keys to be present; the full suite passes on zod 4.
- E11 is closed. vitest was upgraded to 5.1.2; OSV reports no vulnerabilities for it, and tinypool is no longer in the dependency tree at all (vitest 5 does not use it).
- New surface reviewed. GET /api/config/summary returns provider and model names only: a test with a sentinel provider key proves the key never appears in the response, and no endpoint address is returned. The per-request model override on /api/extract, /api/infer-schema and /api/ask is a name sent to the operator's configured endpoint; it cannot change the endpoint or supply a key, it is refused with MODEL_NOT_CONFIGURED when no provider is configured, and the response records the model that served. GET /api/jobs returns job summaries under the same authentication treatment as the rest of the API. In the playground, the API key and admin token live in the tab's session storage only, and the recent-addresses list stores addresses only (no keys, tokens, form contents or results). Error paths were re-read for raw upstream text: the provider clients (chat, transcription, embeddings) now answer with plain sentences naming what to check, and the one remaining error.message surface, in search failures, carries only PageGlean's own ScrapeError text.
- Dependency changes in this pass: zod 3.25.76 to 4.6.7 (above), typescript 5.9.3 to 7.0.2 (type-checks and builds both the server and the SDK cleanly), vitest 3.2.7 to 5.1.2 (full suite green). Evaluated and not taken: undici 8.14.1 (the proxied-fetching test in tests/security-fetch.test.ts timed out on three runs under undici 8 and passes under 7.30.5, so undici stays at 7.30.5) and @types/node 26.6.11 (its bundled fetch types conflict with undici 7's at src/net/httpClient.ts, so @types/node stays at 24). The node 26 base image update was taken as its own commit and is verified by the Docker workflow on the pushed result; if that run fails, the commit is reverted and the exception reopens here.
- Still open, with their dates: E1 and E2 and E8 (browser placement and pinning; review at the multi-container phase or 2027-06-30), E3 (no alerting is built; the structured security event log remains the compensating control; review 2027-03-31), E5 (install-script review; by 2027-01-31), E7 (the base image digest pin still awaits the repository owner's own Docker Hub approval, which no agent may substitute; by 2027-01-31), E12 (the operator benchmarking switch; review 2027-06-30).

Follow-up, 2026-12-08 (playground rebuild review): the Direction B playground rebuild (console layout, jump-to search, live count badges, settings reorganisation) was reviewed against the hunt methods for DOM injection, cross-site scripting, API misconfiguration, authentication bypass, CORS, clickjacking, error handling, source leakage and SSRF, with live proofs against the running app rather than code reading alone. Proven and fixed: none. No security defect was proven in the rebuilt surface. Exercised and cleared:

- DOM and XSS: public/app.js contains no innerHTML, outerHTML, insertAdjacentHTML or document.write; every dynamic string is rendered through text nodes. Live proofs: a fixture page whose title and heading carry an img onerror payload and an svg onload payload was scraped and rendered with no execution; an API key created through the dashboard with a script-bearing name rendered as inert text, and its usage view showed the same name inert; a share link whose hash carries the same payload as a form value restored it as inert input text; junk and malformed share hashes are ignored without a page error. The theme bootstrap whitelists the stored theme value to dark or light before applying it, and the stored settings values are parsed as JSON with fixed keys.
- API misconfiguration: GET /api/config/summary on both a plain and an LLM-configured instance returns flags and provider and model names only, no endpoint address and no key material. A __proto__ field in a request body is refused by name as an unknown field; malformed JSON, wrong types, unknown routes and wrong methods return the generic JSON error with a request id and no stack detail.
- Authentication: on a keys-required instance, /api/jobs, /api/monitors, /api/snapshots and /api/config/summary return 401 without a key; the key list and key creation return 401 without a dashboard session. The only public document is /api/openapi.json, the published specification.
- CORS and clickjacking: no cross-origin allowance is reflected for a foreign origin on reads or preflights, and the playground still ships frame-ancestors 'none' with X-Frame-Options DENY, nosniff, HSTS and referrer-policy no-referrer.
- Source leakage: /.git paths, /package.json, /src paths, /.env, docs and node_modules paths, and traversal variants of them, all return 404. The snapshot HTML view is served as text/plain under a default-src 'none' sandbox policy, so stored pages cannot execute in the app origin.
- SSRF: with the address policy on, the rebuilt UI's scrape of a loopback app address and of the link-local metadata address both return the generic blocked-address error.

Two content defects found in the same pass were corrected, neither a security issue: the README body-limit sentence now states the 32 KB default and the 256 KB limit on the list-carrying endpoints (it previously implied 256 KB everywhere), and the playground interval wording now gives exact compound durations (a 90 minute interval read "every 2 hours"; it now reads "1 hour 30 minutes"). One interaction defect was also fixed: the welcome tour card and the setup prompt card shared the same fixed corner and could stack, the later card covering the earlier one's controls; opening one now dismisses the other.

Follow-up, 2026-12-10 (full repository checkout): the whole repository was re-checked at the maintainer's order: security against this standard, functional bugs, the playground at phone, tablet and desktop widths in both themes, and brand consistency. Method: the hunt skills for SSRF, API misconfiguration, authentication bypass, brute force, file upload, CORS, CSRF, race conditions, source leakage, exceptional conditions and business logic used as the working method per area; every one of the 52 OpenAPI operations exercised live against a running instance with edge inputs; 101 screenshots taken across the UI pass; both lockfiles (226 unique name and version pairs) swept against OSV; the working tree and all 102 commits scanned for secrets; fresh research on current SSRF bypasses, DNS rebinding, URL parser differentials, Playwright sandbox behaviour and dependency advisories, each item checked against the code before it was believed. Docker is still not installed on this machine, so the Section 7 runtime items stay Unverified, as recorded below; the Docker files and the CI workflow were reviewed at file level.

Findings, all proven before they were fixed, each with a regression test:

- F1 (new). One API key could read and delete another key's objects. Jobs recorded their creating key but nothing checked it, and snapshots, monitors and schedules recorded no owner at all. Proven live on a keys-required instance: a second key read the first key's crawl results and snapshot in full (HTTP 200) and deleted the first key's monitor (HTTP 200). Fix: snapshots, monitors and schedules now record the creating key the way jobs already did; every read, list, run and delete answers 404 for another key's object, as if it did not exist; the owner field is never served in a response. Objects created without a key (open mode, the dashboard session, a monitor's own scheduled run) stay visible to every caller, as before. Proven by tests/ownership.test.ts, which runs the original proof and now gets 404 at every step while the owner keeps full access.
- F2 (new). Two routes were missing from the scope table: GET /api/jobs and GET /api/config/summary carried no scope entry, so a key holding only the parse scope read both (proven live, HTTP 200). Both now require the scrape scope, with a regression test in tests/keys.test.ts.
- F3 (new). The snapshot byte cap could be overshot by concurrent saves: the cap check and the byte accounting were separated by an await, so eight concurrent saves against a 4,000 byte cap all succeeded and stored 14,056 bytes (proven at store level). save() now reserves the bytes in the same step as the check and gives them back when a write fails; a concurrency test holds the cap.
- F4 (new). The recipe store lost concurrent saves: eight saves for eight different hosts raced on one temp file and one in-memory swap, seven were refused and memory and disk ended up holding different hosts (proven at store level). Mutations now run through a serial write chain, the same pattern the monitor store uses, and each write goes to its own temp file; a concurrency test holds all eight.
- Minor. GET /api/snapshots returned the archive's absolute directory path, and the Quarry export returned the server's pages file path and named it in a failure message. Neither is served any more; the one test that asserted the path now asserts its absence.
- Malformed percent-encoding in a path parameter (for example /api/snapshots/%ZZ) returned HTTP 500 on every parameterised route: Express raises a URIError when it cannot decode a parameter, and it fell into the generic 500 handler. Found in the live exercise rather than the standard pass. It now answers 400 INVALID_REQUEST, with a regression test across four parameterised routes in tests/security.test.ts.
- pdf.js opened parsed documents with code evaluation allowed. Parsed files are untrusted input and text extraction never needs evaluation; the document now opens with isEvalSupported off.

Exceptions revisited, one by one:

- E1, E2, E3, E5, E8 and E12 remain open for the reasons already recorded, with their dates unchanged (E5 by 2027-01-31; E3 by 2027-03-31; E1, E2, E8 and E12 at the multi-container phase or 2027-06-30). E4, E6, E9, E10 and E11 stay closed, as the Phase F follow-up recorded.
- E7 stays open, with two updates. The digest is now in hand: the Docker Hub API gives the index digest sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f for node:26-bookworm-slim. The pin itself still awaits the repository owner's own Docker Hub approval, which no agent may substitute; it remains a one line change. The table above also still names node:24 in E7's text; the Dockerfile moved to node:26 in the Phase F pass.
- E13 (new). css-what 6.2.2, reached through css-select and cheerio, carries three moderate advisories (GHSA-2xp8-p559-r942, GHSA-4x64-245j-54h4, GHSA-9j36-46c5-8qff). The only fixed release is css-what 8.1.0, a major version outside css-select's declared range, so no in-range fix exists. The selectors PageGlean runs itself are fixed strings in src/clean/convert.ts and src/extract/extract.ts; caller-supplied selectors reach the parser only through recipe fields, which an authorised caller writes. Timing checks on the selectors actually run, against adversarial documents (nesting 1,600 deep, 16,000 sections), scale linearly. Recorded as an exception; revisit at the cheerio major upgrade, or 2027-06-30.
- E14 (new). domutils 3.2.2 sits in the range named by CVE-2026-145165 (fixed in 4.1.0, outside the range cheerio 1.x declares). The same adversarial-document timing checks cover the domutils-backed traversal the converter runs, with linear scaling. Recorded as an exception on the same terms as E13.

Research items checked against the code and cleared: the Python renderer's address checker fails closed (a name that will not resolve is blocked, literal addresses are classified directly, and every resolved address is checked again per request), so the residual there is E1 and not a parser differential. The Playwright sandbox default was reviewed and deliberately not changed: it cannot be verified in Docker from this machine, and changing the default risks breaking the browser engine for every Docker user; it is recorded under E2 instead. Node's bundled undici is used only against the operator's own configured provider endpoint, which is a deployment note, not a code fix. The proxy hop's address pinning residual is the one already recorded under the 2026-12-08 F1 fix.

Cleared areas in this pass, with what was checked: SSRF (webhook addresses are validated when a monitor is registered and re-validated with connection binding on every delivery; no redirects are followed), authentication bypass, brute force, file upload, CORS, CSRF, exceptional conditions, and business logic apart from F1 and F2. Three observations are recorded without a fix: the MCP handler does not re-check the crawl and map bounds its tool schemas declare (the crawl itself still runs under the server's configured limits, and the MCP server is the operator's own local process); the session cookie's Secure flag depends on the deployment terminating TLS in front of the app (no trust-proxy setting exists); and a RENDER_FAILED error can carry up to 300 characters of the render helper's stderr, which is the operator's own tooling output.

Test evidence: the suite stood at 367 passed and 11 skipped at the start of this pass. The 11 skips are environment gates, not hidden failures: ten browser tests skip when the Playwright stack is not configured for the test process, and one export test skips without its fixture directory. With the Playwright environment set, the full run after these fixes is 387 passed, 0 skipped, 0 failed, across 43 files. `npm audit` remains blocked by this environment's egress proxy policy, as recorded below; the OSV sweep above stands in for it. One supply gap found by inspection is fixed in this pass: Dependabot now watches the SDK's own lockfile under /sdk, and a CI workflow runs both test suites on push and pull request, with the same SHA-pinned actions the Docker workflow uses.

## Unverified (could not be tested in this environment)

- Section 1 and 3.7: SSRF tests from inside a deployed container, and every network layer control (egress firewalling, container networks, metadata service hardening). Docker is not installed on the audit machine and v0.1 has no multi container deployment to test against.
- Section 6.1: `npm audit` at release level and `npm audit signatures`. The registry endpoints are blocked by the egress proxy policy here; OSV triage stands in for the audit, and signatures have no stand-in.
- Section 6.2: Dependabot alert settings (a GitHub platform setting, not visible from this environment) and pre-deployment image scanning (no scanner and no image here).
- Section 7: every runtime property of the container (identity in practice, seccomp and AppArmor state, read-only filesystem behaviour, resource limit behaviour under load, the memory exhaustion test, and the deployed configuration capture). The files were fixed and reviewed line by line; the running behaviour is unproven until someone builds the image.
- Section 8.2: the newest image layers (no image exists here). The full Git history was checked.
- Section 9: the CIS Docker Benchmark version matching (no deployed Docker version exists to match against).

## Not applicable (summary)

- Section 4.1 (all 15 items) and the ownership items of 4.2: v0.1 has no API keys, accounts, jobs, stored results, or exports. These sections become release gates before `pg-` keys ship, exactly as the standard states.
- Section 3.7 (7 of 8 items): the network layer rules assume separate fetcher, browser, and API containers. The v0.1 deployment is a single container on the operator's own machine; there is no internal network for the fetcher to be separated from. They become gates if the deployment shape changes.
- Section 4.3: query parameter rules (the API takes no query parameters), export filenames, and archive handling (no such features).
- Section 4.4: cookie and session rules (the API sets no cookies), CSRF (no cookie authenticated state changes), download rules (no downloads), hosted TLS (the app serves HTTP; TLS belongs to the operator's terminator, and HSTS is sent for that case), and markdown rendering rules (PageGlean returns markdown as data and renders none of it).
- Section 5.1: upgrade-insecure-requests (conditional on an all-HTTPS surface; see F7). Section 5.3: download and fingerprinting rules (no downloads; no fingerprinted assets).
- Section 6.2: GitHub Actions items (no workflows exist). Section 6.3: the base image rebuild cycle (no release cycle exists yet). Section 7.1: build secrets (none are used). Section 7.3: Docker daemon and host update items (operator host properties). Section 8.1: secret delivery, scope, and rotation items (v0.1 uses no secrets). Section 8.2: the npm package allowlist (the package is not published) and .env.example (no template is committed). Section 8.3: backups (none leave the host). Section 9: the LLM review (no LLM feature in v0.1).

## Test evidence

- Full suite after the fixes: 119 tests, all passing, when the Playwright Python environment is available; 118 passing and 1 skipped (the browser escalation test) without it. Baseline before the audit: 66 passing, 1 skipped.
- New or extended suites: tests/security.test.ts (headers, methods, body handling, request IDs, inbound limits, hostile content), tests/security-fetch.test.ts (connection binding canary, proxied fetching, size limits on the wire, total deadline, renderer kill, browser helper policy and classifier parity), plus extended cases in tests/ipRules.test.ts, tests/checkUrl.test.ts, tests/api.test.ts, and a slow route with a concurrency counter in tests/fixtureServer.ts.
- Live check after the fixes, run with PAGEGLEAN_ALLOW_BENCHMARKING=1 on this machine: five public pages scraped, four clean and one (example.com) with the known warning that Chromium cannot reach live sites through this machine's proxy. Results in docs/live-scrape-results.md.
- Every pre-fix proof in this report was rerun after its fix and now fails closed or behaves as specified.
