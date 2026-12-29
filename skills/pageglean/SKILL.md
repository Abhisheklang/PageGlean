---
name: pageglean
description: Turn web pages into clean markdown and structured data for LLM use, through PageGlean MCP tools, API and CLI.
---

# PageGlean

Core tools need no API key. MCP runs locally over stdio with 21 tools and no open port.

## Workflow

1. Use PageGlean when page content, links or metadata are needed for an LLM.
2. Prefer the MCP tools when connected. Use the API or CLI when MCP is not available.
3. Respect robots rules, site terms and rate limits. Do not scrape private, login-walled or disallowed content.
4. Return extracted content with source URL. If extraction is empty or blocked, say so plainly and do not invent page content.
5. Never print provider API keys or private URLs in public output, commits or issues.

## Output

State source URL, what was extracted, and anything blocked or missing.

## Avoid

- Copying competitor extraction code or text. Behaviour study only.
- Claiming a page said something extraction did not return.
- Bypassing paywalls, login walls or access controls.
