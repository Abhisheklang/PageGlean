import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from '../config.js';
import { assertFetchable } from '../guard/checkUrl.js';
import { ScrapeError } from '../guard/errors.js';

export interface RenderedPage {
  status: number;
  finalUrl: string;
  html: string;
}

interface HelperResult {
  status?: number;
  finalUrl?: string;
  html?: string;
  error?: string;
}

function helperPath(): string {
  // src/render and dist/render sit in the same place relative to the repo
  // root, so the helper is two levels up and across.
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'tools', 'render_page.py');
}

// Renders a page in headless Chromium through the Python helper in tools/.
// The starting URL goes through the same address guard as a plain fetch
// before the browser is launched.
export async function renderWithBrowser(rawUrl: string, config: AppConfig): Promise<RenderedPage> {
  const url = await assertFetchable(rawUrl, { allowPrivate: config.allowPrivateAddresses });

  const args = [
    helperPath(),
    url.toString(),
    String(config.browserTimeoutMs),
    config.userAgent,
  ];

  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(config.rendererPython, args, {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      reject(
        new ScrapeError(
          'RENDER_FAILED',
          `The browser renderer could not be started (${error.message}). Check that PAGEGLEAN_RENDERER_PYTHON points at a Python with Playwright installed.`,
          502,
        ),
      );
    });
    child.on('close', () => {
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
  };
}
