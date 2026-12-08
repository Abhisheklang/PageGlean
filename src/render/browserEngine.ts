import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from '../config.js';
import { validateUrl } from '../guard/checkUrl.js';
import { ScrapeError } from '../guard/errors.js';
import type { ActionResult, BrowserAction } from './actions.js';

export interface BrowserRequestRecord {
  url: string;
  resourceType: string;
  decision: 'allowed' | 'blocked';
}

export interface RenderOptions {
  actions?: BrowserAction[];
  screenshot?: boolean;
  visibleText?: boolean;
  collectRequests?: boolean;
}

export interface RenderedPage {
  status: number;
  finalUrl: string;
  html: string;
  // Present when the render was asked for them: a base64 PNG of the
  // visible viewport, the page's visible text, the requests the
  // browser made (from the route interception), and the per-action
  // results.
  screenshot?: string;
  visibleText?: string;
  requests?: BrowserRequestRecord[];
  actionResults?: ActionResult[];
}

interface HelperResult {
  status?: number;
  finalUrl?: string;
  html?: string;
  screenshot?: string;
  visibleText?: string;
  requests?: BrowserRequestRecord[];
  actionResults?: ActionResult[];
  error?: string;
}

// The Python helper gets this much longer than the page load budget to
// start up and shut down. Past it the child is killed: a renderer that
// never exits must not hold a scrape open for ever. The grace period can
// be shortened through the environment, which the security tests use so
// the kill deadline does not take half a minute to prove.
const HELPER_GRACE_MS = Number(process.env.PAGEGLEAN_RENDERER_GRACE_MS ?? 15_000);
const MAX_HELPER_OUTPUT = 32 * 1024 * 1024;

function helperPath(): string {
  // src/render and dist/render sit in the same place relative to the repo
  // root, so the helper is two levels up and across.
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'tools', 'render_page.py');
}

// Renders a page in headless Chromium through the Python helper in tools/.
// The starting URL goes through the same address guard as a plain fetch
// before the browser is launched, and the guard's two policy switches are
// passed to the helper, which applies the same address policy to every
// request the browser makes: navigations, redirects and subresources.
// Options travel to the helper as one JSON argument: the bounded action
// list to perform before reading the page, whether to capture a
// screenshot and the visible text, and whether to record the requests
// the browser makes.
export async function renderWithBrowser(
  rawUrl: string,
  config: AppConfig,
  options: RenderOptions = {},
): Promise<RenderedPage> {
  const { url } = await validateUrl(rawUrl, {
    allowPrivate: config.allowPrivateAddresses,
    allowBenchmarkRange: config.allowBenchmarkRange,
  });

  const args = [
    helperPath(),
    url.toString(),
    String(config.browserTimeoutMs),
    config.userAgent,
  ];
  if (options.actions || options.screenshot || options.visibleText || options.collectRequests) {
    args.push(
      JSON.stringify({
        actions: options.actions ?? [],
        screenshot: options.screenshot === true,
        visibleText: options.visibleText === true,
        collectRequests: options.collectRequests === true,
      }),
    );
  }

  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(config.rendererPython, args, {
      env: {
        ...process.env,
        PAGEGLEAN_HELPER_ALLOW_PRIVATE: config.allowPrivateAddresses ? '1' : '0',
        PAGEGLEAN_HELPER_ALLOW_BENCHMARKING: config.allowBenchmarkRange ? '1' : '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(
        new ScrapeError(
          'RENDER_FAILED',
          'The browser renderer did not finish in time and was stopped. The page may be too heavy to render.',
          502,
        ),
      );
    }, config.browserTimeoutMs + HELPER_GRACE_MS);

    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      if (out.length > MAX_HELPER_OUTPUT) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill('SIGKILL');
        reject(
          new ScrapeError(
            'RENDER_FAILED',
            'The browser renderer produced more output than the limit allows and was stopped.',
            502,
          ),
        );
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new ScrapeError(
          'RENDER_FAILED',
          `The browser renderer could not be started (${error.message}). Check that PAGEGLEAN_RENDERER_PYTHON points at a Python with Playwright installed.`,
          502,
        ),
      );
    });
    child.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (out.trim().length > 0) {
        resolve(out);
      } else {
        reject(
          new ScrapeError(
            'RENDER_FAILED',
            `The browser renderer produced no output. ${err.trim().slice(0, 300)}`.trim(),
            502,
          ),
        );
      }
    });
  });

  let parsed: HelperResult;
  try {
    parsed = JSON.parse(stdout) as HelperResult;
  } catch {
    throw new ScrapeError('RENDER_FAILED', 'The browser renderer returned output that was not JSON. Run tools/render_page.py by hand to see what it prints.', 502);
  }

  if (parsed.error || typeof parsed.html !== 'string') {
    throw new ScrapeError(
      'RENDER_FAILED',
      `The browser could not render this page (${parsed.error ?? 'no HTML returned'}). The site may be down or may be blocking browsers.`,
      502,
    );
  }

  return {
    status: parsed.status ?? 0,
    finalUrl: parsed.finalUrl ?? url.toString(),
    html: parsed.html,
    ...(typeof parsed.screenshot === 'string' ? { screenshot: parsed.screenshot } : {}),
    ...(typeof parsed.visibleText === 'string' ? { visibleText: parsed.visibleText } : {}),
    ...(Array.isArray(parsed.requests) ? { requests: parsed.requests } : {}),
    ...(Array.isArray(parsed.actionResults) ? { actionResults: parsed.actionResults } : {}),
  };
}
