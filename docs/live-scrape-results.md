# Live scrape results

Measured on 2026-12-08 by running `npm run live-check` against the public web from the development machine. Token counts are estimates at four characters per token. Times include the robots.txt read and the per-host wait, so they are end-to-end scrape times, not bare download times.

| Page | Outcome | Engine | HTTP status | Quality score | Text characters | Raw HTML tokens (est.) | Markdown tokens (est.) | Tokens saved | Time (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| https://en.wikipedia.org/wiki/Web_scraping | ok | fetch | 200 | 86 | 28638 | 61969 | 15584 | 74.9% | 2885 |
| https://developer.mozilla.org/en-US/docs/Web/JavaScript | ok | fetch | 200 | 86 | 5868 | 51583 | 2916 | 94.3% | 1129 |
| https://www.rfc-editor.org/rfc/rfc9110.html | ok | fetch | 200 | 95 | 428907 | 296225 | 140528 | 52.6% | 2152 |
| https://nodejs.org/en/learn/getting-started/introduction-to-nodejs | ok | fetch | 200 | 97 | 4038 | 22787 | 1137 | 95% | 1525 |
| https://example.com/ | ok, with warnings: The plain fetch returned only 156 characters of text, and the browser render failed, so the result below may be incomplete. Renderer said: The browser could not render this page (Error: Page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://example.com/
Call log:
  - navigating to "https://example.com/", waiting until "networkidle"
). The site may be down or may be blocking browsers. | fetch | 200 | 10 | 156 | 145 | 39 | 73.1% | 3138 |

Notes:

- example.com is a one-paragraph page. Its extracted text is shorter than the threshold that triggers a browser render, so its row shows an escalation attempt. On the machine these measurements were taken on, the render failed: that machine reaches the web through a proxy that serves the plain fetcher but drops Chromium requests (both plain and tunnelled requests were refused while this file was being prepared), so the fetch result was returned with a warning. Browser escalation against a live public site is therefore unverified here; it is covered instead by the fixture test in tests/scrape.test.ts, where the JavaScript fixture page renders and extracts correctly.
- A failed row stays in the table with the error message. Dropping failures would make the tool look better than it is.
