import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from '../config.js';
import { validateUrl } from '../guard/checkUrl.js';
import { ScrapeError } from '../guard/errors.js';
import type { ActionResult, BrowserAction } from './actions.js';
import type {
  CookieInput,
  ScriptInjection,
  Viewport,
  WaitFor,
} from '../scrape/options.js';

export interface BrowserRequestRecord {
  url: string;
  resourceType: string;
  decision: 'allowed' | 'blocked';
  // Present on network captures: the method, and the response status
  // when one arrived (absent for blocked or failed requests).
  method?: string;
  status?: number;
}

export type BrowserEngineName = 'chromium' | 'firefox' | 'webkit';

export interface ConsoleMessageRecord {
  type: string;
  text: string;
}

export interface DownloadCaptureOptions {
  // The largest single download returned, under the operator cap.
  maxBytes?: number;
  // File extensions allowed, without dots. Narrows the built-in
  // allowlist; executable types are refused whatever is asked.
  allowedTypes?: string[];
}

export interface CapturedDownload {
  filename: string;
  url: string;
  size: number;
  // Base64 file bytes, present only when the download was kept.
  data?: string;
  // Why the download was refused, when it was.
  refusedReason?: string;
}

export interface RenderOptions {
  actions?: BrowserAction[];
  screenshot?: boolean;
  visibleText?: boolean;
  collectRequests?: boolean;
  // Caller page controls, already validated and scoped by the scrape
  // service. Headers are stripped by the helper on requests to hosts
  // other than the target; cookies carry their domain and path so the
  // browser scopes them itself.
  headers?: Record<string, string>;
  cookies?: Required<CookieInput>[];
  userAgent?: string;
  referer?: string;
  waitFor?: WaitFor;
  viewport?: Viewport;
  locale?: string;
  timezoneId?: string;
  script?: ScriptInjection;
  includeIframes?: boolean;
  includeShadowDom?: boolean;
  proxy?: string;
  // Browser depth. The engine defaults to the operator's configured
  // engine; a remote CDP endpoint is operator configuration only and
  // is never taken from a caller.
  engine?: BrowserEngineName;
  fullPageScreenshot?: boolean;
  capturePdf?: boolean;
  captureMhtml?: boolean;
  captureConsole?: boolean;
  captureNetwork?: boolean;
  captureDownloads?: DownloadCaptureOptions;
  // A persistent profile's decrypted storage state to start from,
  // and whether to return the state the render ends with so the
  // caller can write it back. The state is a credential and is never
  // served to API callers.
  storageState?: unknown;
  returnStorageState?: boolean;
}

export interface ScriptResult {
  ok: boolean;
  error?: string;
  durationMs: number;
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
  scriptResult?: ScriptResult;
  waitSatisfied?: boolean;
  // Browser-depth captures, present when asked for and the engine
  // supports them. A capture the engine cannot make (PDF or MHTML
  // outside Chromium) is absent and named in warnings instead.
  engine?: BrowserEngineName;
  fullPageScreenshot?: string;
  pdf?: string;
  pdfBytes?: number;
  mhtml?: string;
  mhtmlBytes?: number;
  consoleMessages?: ConsoleMessageRecord[];
  downloads?: CapturedDownload[];
  storageState?: unknown;
  warnings?: string[];
}

interface HelperResult {
  status?: number;
  finalUrl?: string;
  html?: string;
  screenshot?: string;
  visibleText?: string;
  requests?: BrowserRequestRecord[];
  actionResults?: ActionResult[];
  scriptResult?: ScriptResult;
  waitSatisfied?: boolean;
  engine?: string;
  fullPageScreenshot?: string;
  pdf?: string;
  mhtml?: string;
  consoleMessages?: ConsoleMessageRecord[];
  downloads?: CapturedDownload[];
  storageState?: unknown;
  warnings?: string[];
  error?: string;
}

// Capture size caps. A capture over its cap is dropped with a
// warning, never truncated into a corrupt file.
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const MAX_MHTML_BYTES = 10 * 1024 * 1024;

// The Python helper gets this much longer than the page load budget to
// start up and shut down. Past it the child is killed: a renderer that
// never exits must not hold a scrape open for ever. The grace period can
// be shortened through the environment, which the security tests use so
// the kill deadline does not take half a minute to prove.
export const DEFAULT_RENDERER_GRACE_MS = 15_000;

// A non-numeric or negative setting falls back to the default
// instead of becoming NaN, which would make the kill deadline
// never fire.
export function rendererGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PAGEGLEAN_RENDERER_GRACE_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_RENDERER_GRACE_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_RENDERER_GRACE_MS;
}

const HELPER_GRACE_MS = rendererGraceMs();
const MAX_HELPER_OUTPUT = 64 * 1024 * 1024;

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
    options.userAgent ?? config.userAgent,
  ];
  const engine: BrowserEngineName = options.engine ?? config.browserEngine;
  const hasOptions =
    Object.values(options).some((value) => value !== undefined) ||
    engine !== 'chromium' ||
    config.browserCdpEndpoint !== null;
  if (hasOptions) {
    args.push(
      JSON.stringify({
        actions: options.actions ?? [],
        screenshot: options.screenshot === true,
        visibleText: options.visibleText === true,
        collectRequests: options.collectRequests === true,
        headers: options.headers ?? {},
        cookies: options.cookies ?? [],
        referer: options.referer ?? null,
        waitFor: options.waitFor ?? null,
        viewport: options.viewport ?? null,
        locale: options.locale ?? null,
        timezoneId: options.timezoneId ?? null,
        script: options.script ?? null,
        includeIframes: options.includeIframes === true,
        includeShadowDom: options.includeShadowDom === true,
        proxy: options.proxy ?? null,
        engine,
        // Operator configuration only, passed through for Chromium.
        cdpEndpoint: config.browserCdpEndpoint,
        fullPageScreenshot: options.fullPageScreenshot === true,
        capturePdf: options.capturePdf === true,
        captureMhtml: options.captureMhtml === true,
        captureConsole: options.captureConsole === true,
        captureNetwork: options.captureNetwork === true,
        captureDownloads: options.captureDownloads
          ? {
              maxBytes: Math.min(
                options.captureDownloads.maxBytes ?? config.downloadMaxBytes,
                config.downloadMaxBytes,
              ),
              allowedTypes: options.captureDownloads.allowedTypes ?? null,
            }
          : null,
        storageState: options.storageState ?? null,
        returnStorageState: options.returnStorageState === true,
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

  const warnings: string[] = Array.isArray(parsed.warnings)
    ? parsed.warnings.filter((warning) => typeof warning === 'string')
    : [];
  const cappedCapture = (
    value: string | undefined,
    maxBytes: number,
    label: string,
  ): { data: string; bytes: number } | null => {
    if (typeof value !== 'string') return null;
    const bytes = Buffer.from(value, 'base64').length;
    if (bytes > maxBytes) {
      warnings.push(
        `The ${label} was larger than the ${Math.round(maxBytes / (1024 * 1024))} MB capture limit, so it was left out.`,
      );
      return null;
    }
    return { data: value, bytes };
  };
  const fullPage = cappedCapture(parsed.fullPageScreenshot, MAX_SCREENSHOT_BYTES, 'full-page screenshot');
  const pdf = cappedCapture(parsed.pdf, MAX_PDF_BYTES, 'page PDF');
  const mhtml = cappedCapture(parsed.mhtml, MAX_MHTML_BYTES, 'page MHTML');

  return {
    status: parsed.status ?? 0,
    finalUrl: parsed.finalUrl ?? url.toString(),
    html: parsed.html,
    ...(typeof parsed.screenshot === 'string' ? { screenshot: parsed.screenshot } : {}),
    ...(typeof parsed.visibleText === 'string' ? { visibleText: parsed.visibleText } : {}),
    ...(Array.isArray(parsed.requests) ? { requests: parsed.requests } : {}),
    ...(Array.isArray(parsed.actionResults) ? { actionResults: parsed.actionResults } : {}),
    ...(parsed.scriptResult ? { scriptResult: parsed.scriptResult } : {}),
    ...(typeof parsed.waitSatisfied === 'boolean'
      ? { waitSatisfied: parsed.waitSatisfied }
      : {}),
    engine,
    ...(fullPage ? { fullPageScreenshot: fullPage.data } : {}),
    ...(pdf ? { pdf: pdf.data, pdfBytes: pdf.bytes } : {}),
    ...(mhtml ? { mhtml: mhtml.data, mhtmlBytes: mhtml.bytes } : {}),
    ...(Array.isArray(parsed.consoleMessages)
      ? { consoleMessages: parsed.consoleMessages.slice(0, 200) }
      : {}),
    ...(Array.isArray(parsed.downloads) ? { downloads: parsed.downloads.slice(0, 20) } : {}),
    ...(options.returnStorageState && parsed.storageState !== undefined
      ? { storageState: parsed.storageState }
      : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
