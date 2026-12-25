/**
 * Browser Pool Manager — manages Playwright browser lifecycle.
 *
 * Lazy-launches a browser and manages a pool of pages with configurable limits.
 */

import type { McpServiceConfig } from '@secureyeoman/shared';
import { startEgressProxy, type EgressProxy, type UpstreamProxy } from './browser-proxy.js';
import { validateUrl } from './web-tools.js';

// Playwright types — dynamically imported to keep it optional
type Browser = import('playwright').Browser;
type Page = import('playwright').Page;

export interface BrowserPoolOptions {
  headless: boolean;
  maxPages: number;
  timeoutMs: number;
  /** Throws when a page may not load this URL; applied to every connection. */
  checkUrl: (url: string) => void;
  /** Proxy the filtered traffic leaves through. */
  upstream?: UpstreamProxy;
}

export class BrowserPool {
  private browser: Browser | null = null;
  private egress: EgressProxy | null = null;
  /** The launch in progress, shared by callers that arrive while it runs. */
  private launching: Promise<Browser> | null = null;
  private pages: Page[] = [];
  /** Pages being opened; they hold a slot before they exist. */
  private opening = 0;
  private readonly options: BrowserPoolOptions;

  constructor(options: BrowserPoolOptions) {
    this.options = options;
  }

  static fromConfig(config: McpServiceConfig, upstream?: UpstreamProxy): BrowserPool {
    return new BrowserPool({
      headless: config.browserHeadless,
      maxPages: config.browserMaxPages,
      timeoutMs: config.browserTimeoutMs,
      checkUrl: (url) => {
        validateUrl(url, config);
      },
      upstream,
    });
  }

  async getBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) {
      return this.browser;
    }

    // Cleared when it settles, so a failed launch can be tried again.
    this.launching ??= this.launch().finally(() => {
      this.launching = null;
    });
    return this.launching;
  }

  private async launch(): Promise<Browser> {
    let playwright: typeof import('playwright');
    try {
      playwright = await import('playwright');
    } catch {
      throw new Error(
        'Playwright is not installed. Install it with: npm install playwright && npx playwright install chromium'
      );
    }

    await this.egress?.close();
    const egress = await startEgressProxy(this.options);
    this.egress = egress;
    try {
      this.browser = await playwright.chromium.launch({
        headless: this.options.headless,
        // Chromium skips proxies for loopback and link-local unless told not to.
        proxy: { server: egress.url, bypass: '<-loopback>' },
        // WebRTC would otherwise send UDP past the proxy.
        args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
      });
    } catch (err) {
      this.egress = null;
      await egress.close();
      throw err;
    }
    return this.browser;
  }

  async getPage(): Promise<Page> {
    if (this.pages.length + this.opening >= this.options.maxPages) {
      throw new Error(
        `Browser page limit reached (${this.options.maxPages}). Release a page before opening a new one.`
      );
    }

    this.opening++;
    try {
      const browser = await this.getBrowser();
      const page = await browser.newPage();
      page.setDefaultTimeout(this.options.timeoutMs);
      this.pages.push(page);
      return page;
    } finally {
      this.opening--;
    }
  }

  async releasePage(page: Page): Promise<void> {
    const idx = this.pages.indexOf(page);
    if (idx !== -1) {
      this.pages.splice(idx, 1);
    }
    try {
      if (!page.isClosed()) {
        await page.close();
      }
    } catch {
      // Page already closed
    }
  }

  async shutdown(): Promise<void> {
    // A browser still starting would otherwise outlive the pool.
    await this.launching?.catch(() => undefined);

    for (const page of this.pages) {
      try {
        if (!page.isClosed()) {
          await page.close();
        }
      } catch {
        // Ignore close errors during shutdown
      }
    }
    this.pages = [];

    if (this.browser) {
      try {
        await this.browser.close();
      } catch {
        // Ignore close errors during shutdown
      }
      this.browser = null;
    }

    await this.egress?.close();
    this.egress = null;
  }

  get pageCount(): number {
    return this.pages.length;
  }

  get maxPages(): number {
    return this.options.maxPages;
  }

  get timeoutMs(): number {
    return this.options.timeoutMs;
  }
}
