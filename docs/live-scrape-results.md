# Live scrape results

Measured on 2026-12-08 by running `npm run live-check` against the public web from the development machine. Token counts are estimates at four characters per token. Times include the robots.txt read and the per-host wait, so they are end-to-end scrape times, not bare download times.

## Single page scrapes

| Page | Outcome | Engine | HTTP status | Quality score | Text characters | Raw HTML tokens (est.) | Markdown tokens (est.) | Tokens saved | Time (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| https://en.wikipedia.org/wiki/Web_scraping | ok | fetch | 200 | 86 | 28638 | 61963 | 15584 | 74.8% | 2979 |
| https://developer.mozilla.org/en-US/docs/Web/JavaScript | ok | fetch | 200 | 86 | 5868 | 51583 | 2916 | 94.3% | 1221 |
| https://www.rfc-editor.org/rfc/rfc9110.html | ok | fetch | 200 | 95 | 428907 | 296225 | 140528 | 52.6% | 2053 |
| https://nodejs.org/en/learn/getting-started/introduction-to-nodejs | ok | fetch | 200 | 97 | 4038 | 22787 | 1137 | 95% | 1532 |
| https://example.com/ | ok, with warnings: The plain fetch returned only 156 characters of text, and the browser render failed, so the result below may be incomplete. Renderer said: The browser could not render this page (Error: Page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://example.com/
Call log:
  - navigating to "https://example.com/", waiting until "networkidle"
). The site may be down or may be blocking browsers. | fetch | 200 | 10 | 156 | 145 | 39 | 73.1% | 2333 |

## Crawl of https://en.wikipedia.org/wiki/Web_scraping (maxPages 4, maxDepth 1)

- Pages scraped: 4 (https://en.wikipedia.org/wiki/Web_scraping, https://en.wikipedia.org/wiki/Main_Page, https://en.wikipedia.org/wiki/Wikipedia:Contents, https://en.wikipedia.org/wiki/Portal:Current_events)
- Failures: 0
- URLs discovered: 239
- Note: The crawl stopped at the page limit of 4. Raise maxPages to crawl more of the site.
- Time: 4552 ms

## Map of https://developer.mozilla.org/ (limit 50)

- URLs returned: 50 (50 from the sitemap, 0 from walking links)
- Truncated at the limit of 50: yes
- First URLs: https://developer.mozilla.org/en-US/, https://developer.mozilla.org/en-US/404, https://developer.mozilla.org/en-US/about, https://developer.mozilla.org/en-US/advertising, https://developer.mozilla.org/en-US/blog/
- Time: 5395 ms

## Batch of three pages

- Pages scraped: 3 of 3 in 4817 ms
- ok: https://example.com/ (HTTP 200, 156 markdown characters)
- ok: https://nodejs.org/en/learn/getting-started/introduction-to-nodejs (HTTP 200, 4546 markdown characters)
- ok: https://www.rfc-editor.org/rfc/rfc9110.html (HTTP 200, 562112 markdown characters)

## Extract with a title and description schema

- https://developer.mozilla.org/en-US/docs/Web/JavaScript: quality 86; title from meta, description from meta; missing: none
- https://www.rfc-editor.org/rfc/rfc9110.html: quality 95; title from meta, description from meta; missing: none

## Compare MDN and Node.js learn pages on the same schema

- title: JavaScript | MDN (meta) | Introduction to Node.js | Node.js Learn (meta)
- description: JavaScript (JS) is a lightweight interpreted (or just-in-... (meta) | Node.js® is a free, open-source, cross-platform JavaScrip... (meta)
- Quality scores: https://developer.mozilla.org/en-US/docs/Web/JavaScript 86; https://nodejs.org/en/learn/getting-started/introduction-to-nodejs 97

Notes:

- example.com is a one-paragraph page. Its extracted text is shorter than the threshold that triggers a browser render, so its row shows an escalation attempt. On the machine these measurements were taken on, the render failed: that machine reaches the web through a proxy that serves the plain fetcher but drops Chromium requests (both plain and tunnelled requests were refused while this file was being prepared), so the fetch result was returned with a warning. Browser escalation against a live public site is therefore unverified here; it is covered instead by the fixture test in tests/scrape.test.ts, where the JavaScript fixture page renders and extracts correctly.
- A failed row stays in the table with the error message. Dropping failures would make the tool look better than it is.
