/**
 * Browser Automation Tools — Playwright-based browser tools for MCP.
 *
 * When `exposeBrowser` is disabled (default), all tools return the NOT_AVAILABLE_MSG.
 * When enabled and Playwright is installed, tools use a shared BrowserPool.
 *
 * Every call opens its URL on a page of its own and closes it again, so no
 * client can act on a page (and its logins) that another one opened.
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpServiceConfig } from '@secureyeoman/shared';
import type { ToolMiddleware } from './index.js';
import { wrapToolHandler, errorResponse, jsonResponse } from './tool-utils.js';
import { BrowserPool } from './browser-pool.js';
import { ProxyManager } from './proxy-manager.js';
import { validateUrl } from './web-tools.js';

type Page = import('playwright').Page;
type Route = import('playwright').Route;

export interface BrowserSessionEvent {
  type: 'create' | 'complete' | 'fail' | 'close';
  id?: string;
  toolName?: string;
  url?: string;
  title?: string;
  viewportW?: number;
  viewportH?: number;
  screenshot?: string;
  durationMs?: number;
  error?: string;
}

export type OnBrowserSessionEvent = (event: BrowserSessionEvent) => void | Promise<void>;

const NOT_AVAILABLE_MSG =
  'Browser automation is not available. Set MCP_EXPOSE_BROWSER=true and install Playwright ' +
  '(npm install playwright && npx playwright install chromium) to enable browser tools.';

/** How long a submitted form may take to show its result, as `waitAfter` does for a click. */
const SUBMIT_SETTLE_MS = 1000;

let _pool: BrowserPool | null = null;

function getPool(config: McpServiceConfig): BrowserPool {
  if (!_pool) {
    const upstream = config.proxyEnabled
      ? new ProxyManager(config).getPlaywrightProxyConfig()
      : null;
    _pool = BrowserPool.fromConfig(config, upstream ?? undefined);
  }
  return _pool;
}

/**
 * A pool page that only loads what the web tools' SSRF guard allows. The pool's
 * egress proxy checks everything that reaches the network, redirect hops and
 * WebSockets included; this handler covers what never gets there, such as
 * `file:` URLs. `data:`, `blob:` and `about:` have no reach of their own.
 */
async function openGuardedPage(pool: BrowserPool, config: McpServiceConfig): Promise<Page> {
  const page = await pool.getPage();
  const guard = async (route: Route): Promise<void> => {
    const url = route.request().url();
    let allowed = /^(data|blob|about):/i.test(url);
    if (!allowed) {
      try {
        validateUrl(url, config);
        allowed = true;
      } catch {
        allowed = false;
      }
    }
    await (allowed ? route.continue() : route.abort('blockedbyclient'));
  };
  try {
    await page.route('**/*', guard);
  } catch (err) {
    // The caller never sees this page, so it cannot give the slot back.
    await pool.releasePage(page);
    throw err;
  }
  return page;
}

/** Load `url`, naming the redirect hop when that is what was refused. */
async function openUrl(
  page: Page,
  url: string,
  config: McpServiceConfig,
  timeout: number
): Promise<void> {
  const requested = new URL(url).href;
  let failedHop: string | undefined;
  page.on('requestfailed', (request) => {
    let first = request;
    for (let from = first.redirectedFrom(); from; from = from.redirectedFrom()) first = from;
    if (request.isNavigationRequest() && first.url() === requested) failedHop = request.url();
  });
  try {
    await page.goto(url, { timeout, waitUntil: 'domcontentloaded' });
  } catch (err) {
    // Chromium only reports a network error; the guard says why.
    if (failedHop) validateUrl(failedHop, config);
    throw err;
  }
}

/** Chromium shows an error page of its own when a later navigation fails. */
function assertLoaded(page: Page): void {
  if (page.url().startsWith('chrome-error:')) {
    throw new Error('The page went on to a URL that could not be loaded or is not allowed');
  }
}

/** What the page shows now. */
async function pageState(page: Page): Promise<{ title: string; url: string; snippet: unknown }> {
  const title = await page.title();
  const snippet = await page.evaluate(
    'document.body ? document.body.innerText.slice(0, 2000) : ""'
  );
  assertLoaded(page);
  return { title, url: page.url(), snippet };
}

export function getBrowserPool(): BrowserPool | null {
  return _pool;
}

/** Shut down the browser pool singleton and release resources. */
export async function shutdownBrowserPool(): Promise<void> {
  if (_pool) {
    await _pool.shutdown();
    _pool = null;
  }
}

export function registerBrowserTools(
  server: McpServer,
  config: McpServiceConfig,
  middleware: ToolMiddleware,
  onSessionEvent?: OnBrowserSessionEvent
): void {
  const emit = (event: BrowserSessionEvent) => {
    if (onSessionEvent) {
      try {
        void onSessionEvent(event);
      } catch {
        // Non-fatal: session tracking should never break tool execution
      }
    }
  };

  server.registerTool(
    'browser_navigate',
    {
      description: 'Navigate to a URL and return page title, URL, and a content snippet',
      inputSchema: {
        url: z.string().describe('URL to navigate to'),
        waitFor: z.string().optional().describe('CSS selector to wait for before returning'),
        timeout: z.number().int().min(1000).max(120000).default(30000).describe('Timeout in ms'),
      },
    },
    wrapToolHandler('browser_navigate', middleware, async (args) => {
      if (!config.exposeBrowser) {
        return errorResponse(NOT_AVAILABLE_MSG);
      }
      try {
        validateUrl(args.url, config);
      } catch (err) {
        return errorResponse(err instanceof Error ? err.message : String(err));
      }

      const startTime = Date.now();
      emit({ type: 'create', toolName: 'browser_navigate', url: args.url });

      const pool = getPool(config);
      const page = await openGuardedPage(pool, config);
      try {
        await openUrl(page, args.url, config, args.timeout);

        if (args.waitFor) {
          await page.waitForSelector(args.waitFor, { timeout: args.timeout });
        }

        const state = await pageState(page);

        emit({
          type: 'complete',
          toolName: 'browser_navigate',
          url: state.url,
          title: state.title,
          durationMs: Date.now() - startTime,
        });

        return jsonResponse(state);
      } catch (err) {
        emit({
          type: 'fail',
          toolName: 'browser_navigate',
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        emit({ type: 'close' });
        await pool.releasePage(page);
      }
    })
  );

  server.registerTool(
    'browser_screenshot',
    {
      description: 'Take a screenshot of a webpage and return it as a PNG image',
      inputSchema: {
        url: z.string().describe('URL to screenshot'),
        fullPage: z.boolean().default(false).describe('Capture full page or viewport only'),
        width: z.number().int().min(320).max(3840).default(1280).describe('Viewport width'),
        height: z.number().int().min(240).max(2160).default(720).describe('Viewport height'),
      },
    },
    wrapToolHandler('browser_screenshot', middleware, async (args) => {
      if (!config.exposeBrowser) {
        return errorResponse(NOT_AVAILABLE_MSG);
      }
      try {
        validateUrl(args.url, config);
      } catch (err) {
        return errorResponse(err instanceof Error ? err.message : String(err));
      }

      const startTime = Date.now();
      emit({
        type: 'create',
        toolName: 'browser_screenshot',
        url: args.url,
        viewportW: args.width,
        viewportH: args.height,
      });

      const pool = getPool(config);
      const page = await openGuardedPage(pool, config);
      try {
        await page.setViewportSize({ width: args.width, height: args.height });
        await openUrl(page, args.url, config, pool.timeoutMs);

        const buffer = await page.screenshot({ fullPage: args.fullPage });
        const base64 = buffer.toString('base64');
        const title = await page.title();
        assertLoaded(page);

        emit({
          type: 'complete',
          toolName: 'browser_screenshot',
          url: page.url(),
          title,
          screenshot: base64,
          viewportW: args.width,
          viewportH: args.height,
          durationMs: Date.now() - startTime,
        });

        return {
          content: [
            {
              type: 'text' as const,
              text: `Screenshot captured (${args.width}x${args.height}, fullPage=${args.fullPage})`,
            },
            { type: 'image' as const, data: base64, mimeType: 'image/png' },
          ],
        };
      } catch (err) {
        emit({
          type: 'fail',
          toolName: 'browser_screenshot',
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        emit({ type: 'close', toolName: 'browser_screenshot' });
        await pool.releasePage(page);
      }
    })
  );

  server.registerTool(
    'browser_click',
    {
      description:
        'Open a URL, click an element by CSS selector and return the resulting page title, URL and a content snippet',
      inputSchema: {
        url: z.string().describe('URL of the page to act on'),
        selector: z.string().describe('CSS selector of element to click'),
        waitAfter: z
          .number()
          .int()
          .min(0)
          .max(10000)
          .default(1000)
          .describe('Wait time after click in ms'),
      },
    },
    wrapToolHandler('browser_click', middleware, async (args) => {
      if (!config.exposeBrowser) {
        return errorResponse(NOT_AVAILABLE_MSG);
      }
      try {
        validateUrl(args.url, config);
      } catch (err) {
        return errorResponse(err instanceof Error ? err.message : String(err));
      }

      const startTime = Date.now();
      emit({ type: 'create', toolName: 'browser_click', url: args.url });

      const pool = getPool(config);
      const page = await openGuardedPage(pool, config);
      try {
        await openUrl(page, args.url, config, pool.timeoutMs);
        await page.click(args.selector);
        if (args.waitAfter > 0) {
          await page.waitForTimeout(args.waitAfter);
        }
        const state = await pageState(page);

        emit({
          type: 'complete',
          toolName: 'browser_click',
          url: state.url,
          title: state.title,
          durationMs: Date.now() - startTime,
        });

        return jsonResponse({ clicked: args.selector, ...state });
      } catch (err) {
        emit({
          type: 'fail',
          toolName: 'browser_click',
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        emit({ type: 'close', toolName: 'browser_click' });
        await pool.releasePage(page);
      }
    })
  );

  server.registerTool(
    'browser_fill',
    {
      description:
        'Open a URL, fill in a form field by CSS selector (optionally submitting it) and return the resulting page title, URL and a content snippet',
      inputSchema: {
        url: z.string().describe('URL of the page to act on'),
        selector: z.string().describe('CSS selector of the input element'),
        value: z.string().describe('Value to fill in'),
        submit: z
          .boolean()
          .default(false)
          .describe('Press Enter in the field afterwards, which submits most forms'),
      },
    },
    wrapToolHandler('browser_fill', middleware, async (args) => {
      if (!config.exposeBrowser) {
        return errorResponse(NOT_AVAILABLE_MSG);
      }
      try {
        validateUrl(args.url, config);
      } catch (err) {
        return errorResponse(err instanceof Error ? err.message : String(err));
      }

      const startTime = Date.now();
      emit({ type: 'create', toolName: 'browser_fill', url: args.url });

      const pool = getPool(config);
      const page = await openGuardedPage(pool, config);
      try {
        await openUrl(page, args.url, config, pool.timeoutMs);
        await page.fill(args.selector, args.value);
        if (args.submit) {
          await page.press(args.selector, 'Enter');
          await page.waitForTimeout(SUBMIT_SETTLE_MS);
        }
        const state = await pageState(page);

        emit({
          type: 'complete',
          toolName: 'browser_fill',
          url: state.url,
          title: state.title,
          durationMs: Date.now() - startTime,
        });

        return jsonResponse({ filled: args.selector, submitted: args.submit, ...state });
      } catch (err) {
        emit({
          type: 'fail',
          toolName: 'browser_fill',
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        emit({ type: 'close', toolName: 'browser_fill' });
        await pool.releasePage(page);
      }
    })
  );

  server.registerTool(
    'browser_evaluate',
    {
      description:
        'Open a URL, execute JavaScript on the page and return its result: a text as it is, anything else as JSON',
      inputSchema: {
        url: z.string().describe('URL of the page to run the script on'),
        script: z.string().describe('JavaScript code to evaluate'),
      },
    },
    wrapToolHandler('browser_evaluate', middleware, async (args) => {
      if (!config.exposeBrowser) {
        return errorResponse(NOT_AVAILABLE_MSG);
      }
      try {
        validateUrl(args.url, config);
      } catch (err) {
        return errorResponse(err instanceof Error ? err.message : String(err));
      }

      const startTime = Date.now();
      emit({ type: 'create', toolName: 'browser_evaluate', url: args.url });

      const pool = getPool(config);
      const page = await openGuardedPage(pool, config);
      try {
        await openUrl(page, args.url, config, pool.timeoutMs);
        const result = await page.evaluate(args.script);

        emit({
          type: 'complete',
          toolName: 'browser_evaluate',
          url: page.url(),
          durationMs: Date.now() - startTime,
        });

        return jsonResponse(result ?? null);
      } catch (err) {
        emit({
          type: 'fail',
          toolName: 'browser_evaluate',
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        emit({ type: 'close', toolName: 'browser_evaluate' });
        await pool.releasePage(page);
      }
    })
  );

  server.registerTool(
    'browser_pdf',
    {
      description: 'Generate a PDF from a webpage and return it as an embedded resource',
      inputSchema: {
        url: z.string().describe('URL to generate PDF from'),
        format: z.enum(['A4', 'Letter', 'Legal']).default('A4').describe('Paper format'),
      },
    },
    wrapToolHandler('browser_pdf', middleware, async (args) => {
      if (!config.exposeBrowser) {
        return errorResponse(NOT_AVAILABLE_MSG);
      }
      try {
        validateUrl(args.url, config);
      } catch (err) {
        return errorResponse(err instanceof Error ? err.message : String(err));
      }

      const startTime = Date.now();
      emit({ type: 'create', toolName: 'browser_pdf', url: args.url });

      const pool = getPool(config);
      const page = await openGuardedPage(pool, config);
      try {
        await openUrl(page, args.url, config, pool.timeoutMs);

        const buffer = await page.pdf({ format: args.format });
        const base64 = buffer.toString('base64');
        const title = await page.title();
        assertLoaded(page);

        emit({
          type: 'complete',
          toolName: 'browser_pdf',
          url: page.url(),
          title,
          durationMs: Date.now() - startTime,
        });

        return {
          content: [
            { type: 'text' as const, text: `PDF generated (${args.format})` },
            {
              type: 'resource' as const,
              resource: { uri: page.url(), mimeType: 'application/pdf', blob: base64 },
            },
          ],
        };
      } catch (err) {
        emit({
          type: 'fail',
          toolName: 'browser_pdf',
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        emit({ type: 'close', toolName: 'browser_pdf' });
        await pool.releasePage(page);
      }
    })
  );
}
