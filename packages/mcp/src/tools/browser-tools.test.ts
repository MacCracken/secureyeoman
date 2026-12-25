/**
 * Browser Tools — unit tests for Playwright-based browser automation tools.
 *
 * Mocks Playwright to test tool registration, config gating, and page pool limits.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { registerBrowserTools, getBrowserPool, shutdownBrowserPool } from './browser-tools.js';
import { BrowserPool } from './browser-pool.js';

// ── Mock Playwright ──────────────────────────────────────────────

const mockPage = {
  goto: vi.fn().mockResolvedValue(undefined),
  title: vi.fn().mockResolvedValue('Test Page'),
  url: vi.fn().mockReturnValue('https://example.com'),
  evaluate: vi.fn().mockResolvedValue('Hello world content'),
  click: vi.fn().mockResolvedValue(undefined),
  fill: vi.fn().mockResolvedValue(undefined),
  press: vi.fn().mockResolvedValue(undefined),
  on: vi.fn(),
  screenshot: vi.fn().mockResolvedValue(Buffer.from('fake-png')),
  pdf: vi.fn().mockResolvedValue(Buffer.from('fake-pdf')),
  setViewportSize: vi.fn().mockResolvedValue(undefined),
  waitForSelector: vi.fn().mockResolvedValue(undefined),
  waitForTimeout: vi.fn().mockResolvedValue(undefined),
  setDefaultTimeout: vi.fn(),
  route: vi.fn().mockResolvedValue(undefined),
  close: vi.fn().mockResolvedValue(undefined),
  isClosed: vi.fn().mockReturnValue(false),
};

const mockBrowser = {
  newPage: vi.fn().mockResolvedValue(mockPage),
  close: vi.fn().mockResolvedValue(undefined),
  isConnected: vi.fn().mockReturnValue(true),
};

const launch = vi.hoisted(() => vi.fn());
vi.mock('playwright', () => ({ chromium: { launch } }));
beforeEach(() => {
  launch.mockReset().mockResolvedValue(mockBrowser);
});

// ── Mock MCP Server ──────────────────────────────────────────────

interface ToolHandler {
  (
    args: Record<string, unknown>
  ): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;
}

function createMockServer() {
  const tools = new Map<string, ToolHandler>();
  return {
    registerTool: vi.fn(
      (
        name: string,
        _opts: { description: string; inputSchema: unknown },
        handler: ToolHandler
      ) => {
        tools.set(name, handler);
      }
    ),
    getHandler(name: string): ToolHandler | undefined {
      return tools.get(name);
    },
  };
}

// ── Mock Middleware ───────────────────────────────────────────────

const mockMiddleware = {
  rateLimiter: { check: vi.fn().mockReturnValue({ allowed: true }) },
  inputValidator: { validate: vi.fn().mockReturnValue({ blocked: false }) },
  auditLogger: { wrap: vi.fn((_name: string, _args: unknown, fn: () => unknown) => fn()) },
  secretRedactor: { redact: vi.fn((v: unknown) => v) },
};

// ── Tests ────────────────────────────────────────────────────────

describe('registerBrowserTools', () => {
  it('exports registerBrowserTools as a function', () => {
    expect(typeof registerBrowserTools).toBe('function');
  });

  it('accepts four arguments (server, config, middleware, onSessionEvent?)', () => {
    expect(registerBrowserTools.length).toBeGreaterThanOrEqual(3);
  });

  it('registers all 6 browser tools', () => {
    const server = createMockServer();
    const config = createConfig(false);
    registerBrowserTools(server as any, config, mockMiddleware as any);

    expect(server.registerTool).toHaveBeenCalledTimes(6);
    const toolNames = server.registerTool.mock.calls.map((c: unknown[]) => c[0]);
    expect(toolNames).toContain('browser_navigate');
    expect(toolNames).toContain('browser_screenshot');
    expect(toolNames).toContain('browser_click');
    expect(toolNames).toContain('browser_fill');
    expect(toolNames).toContain('browser_evaluate');
    expect(toolNames).toContain('browser_pdf');
  });
});

describe('browser tools with exposeBrowser=false', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    server = createMockServer();
    registerBrowserTools(server as any, createConfig(false), mockMiddleware as any);
  });

  it('browser_navigate returns NOT_AVAILABLE when disabled', async () => {
    const handler = server.getHandler('browser_navigate')!;
    const result = await handler({ url: 'https://example.com', timeout: 30000 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not available');
  });

  it('browser_screenshot returns NOT_AVAILABLE when disabled', async () => {
    const handler = server.getHandler('browser_screenshot')!;
    const result = await handler({
      url: 'https://example.com',
      fullPage: false,
      width: 1280,
      height: 720,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not available');
  });

  it('browser_click returns NOT_AVAILABLE when disabled', async () => {
    const handler = server.getHandler('browser_click')!;
    const result = await handler({ selector: '#btn', waitAfter: 1000 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not available');
  });

  it('browser_fill returns NOT_AVAILABLE when disabled', async () => {
    const handler = server.getHandler('browser_fill')!;
    const result = await handler({ selector: '#input', value: 'hello' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not available');
  });

  it('browser_evaluate returns NOT_AVAILABLE when disabled', async () => {
    const handler = server.getHandler('browser_evaluate')!;
    const result = await handler({ script: 'document.title' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not available');
  });

  it('browser_pdf returns NOT_AVAILABLE when disabled', async () => {
    const handler = server.getHandler('browser_pdf')!;
    const result = await handler({ url: 'https://example.com', format: 'A4' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not available');
  });
});

describe('browser tools with exposeBrowser=true', () => {
  let server: ReturnType<typeof createMockServer>;

  beforeEach(() => {
    vi.clearAllMocks();
    server = createMockServer();
    registerBrowserTools(server as any, createConfig(true), mockMiddleware as any);
  });

  it('refuses to navigate to private, metadata or file URLs', async () => {
    for (const tool of ['browser_navigate', 'browser_screenshot', 'browser_pdf']) {
      for (const url of [
        'http://169.254.169.254/latest/meta-data/',
        'http://127.0.0.1:18789/api/v1/auth/me',
        'file:///etc/passwd',
      ]) {
        const result = await server.getHandler(tool)!({
          url,
          timeout: 30000,
          fullPage: false,
          width: 1280,
          height: 720,
          format: 'A4',
        });
        expect(result.isError, `${tool} ${url}`).toBe(true);
      }
    }
    expect(mockPage.goto).not.toHaveBeenCalled();
  });

  it('keeps the page from loading file URLs and private hosts itself', async () => {
    await server.getHandler('browser_navigate')!({ url: 'https://example.com', timeout: 30000 });
    expect(mockPage.route).toHaveBeenCalledWith('**/*', expect.any(Function));
    const guard = mockPage.route.mock.calls[0]![1] as (route: unknown) => Promise<void>;
    const decide = async (url: string) => {
      const route = {
        request: () => ({ url: () => url }),
        continue: vi.fn().mockResolvedValue(undefined),
        abort: vi.fn().mockResolvedValue(undefined),
      };
      await guard(route);
      return route.abort.mock.calls.length > 0 ? 'blocked' : 'allowed';
    };
    expect(await decide('https://example.com/app.js')).toBe('allowed');
    expect(await decide('data:image/png;base64,AAAA')).toBe('allowed');
    expect(await decide('http://169.254.169.254/latest/meta-data/')).toBe('blocked');
    expect(await decide('http://[fd00::1]/')).toBe('blocked');
    expect(await decide('http://localhost:3001/')).toBe('blocked');
    expect(await decide('file:///etc/passwd')).toBe('blocked');
  });

  it('sends all browser traffic, loopback included, through a proxy that refuses private hosts', async () => {
    await shutdownBrowserPool();
    let hits = 0;
    const internal = http.createServer((_req, res) => {
      hits++;
      res.end('INTERNAL');
    });
    await new Promise<void>((resolve) => internal.listen(0, '127.0.0.1', resolve));
    try {
      await server.getHandler('browser_navigate')!({ url: 'https://example.com', timeout: 30000 });
      const { proxy } = launch.mock.calls[0]![0] as { proxy: { server: string; bypass: string } };
      expect(proxy.bypass).toBe('<-loopback>');

      const { port } = internal.address() as AddressInfo;
      const answered = await new Promise((resolve) => {
        http
          .get({
            host: '127.0.0.1',
            port: new URL(proxy.server).port,
            path: `http://127.0.0.1:${port}/`,
          })
          .on('response', () => resolve(true))
          .on('error', () => resolve(false));
      });
      expect(answered).toBe(false);
      expect(hits).toBe(0);
    } finally {
      internal.close();
    }
  });

  it('gives the page slot back when the guard cannot be installed', async () => {
    const navigate = () =>
      server.getHandler('browser_navigate')!({ url: 'https://example.com', timeout: 30000 });
    for (let i = 0; i < 5; i++) {
      mockPage.route.mockRejectedValueOnce(new Error('Target closed'));
      expect((await navigate()).content[0].text).toContain('Target closed');
    }
    expect((await navigate()).isError).toBeUndefined();
  });

  it('names the redirect hop that was refused', async () => {
    mockPage.goto.mockImplementationOnce(async () => {
      const first = { url: () => 'https://example.com/', redirectedFrom: () => null };
      const failed = mockPage.on.mock.calls.find(([event]) => event === 'requestfailed')![1];
      failed({
        url: () => 'http://169.254.169.254/latest/',
        redirectedFrom: () => first,
        isNavigationRequest: () => true,
      });
      throw new Error('net::ERR_EMPTY_RESPONSE');
    });
    const result = await server.getHandler('browser_navigate')!({
      url: 'https://example.com',
      timeout: 30000,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('http://169.254.169.254/latest/');
    expect(result.content[0].text).toContain('blocked');
  });

  it("does not return Chromium's error page as page content", async () => {
    mockPage.url.mockReturnValue('chrome-error://chromewebdata/');
    try {
      const url = 'https://example.com';
      for (const [tool, args] of [
        ['browser_navigate', { url, timeout: 30000 }],
        ['browser_screenshot', { url, fullPage: false, width: 1280, height: 720 }],
        ['browser_pdf', { url, format: 'A4' }],
        ['browser_click', { url, selector: '#go', waitAfter: 0 }],
      ] as const) {
        const result = await server.getHandler(tool)!(args);
        expect(result.isError, tool).toBe(true);
      }
    } finally {
      mockPage.url.mockReturnValue('https://example.com');
    }
  });

  it('browser_navigate returns page info', async () => {
    const handler = server.getHandler('browser_navigate')!;
    const result = await handler({ url: 'https://example.com', timeout: 30000 });
    expect(result.isError, result.content[0].text).toBeUndefined();
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.title).toBe('Test Page');
    expect(parsed.url).toBe('https://example.com');
  });

  it('browser_screenshot returns PNG image content', async () => {
    const handler = server.getHandler('browser_screenshot')!;
    const result = await handler({
      url: 'https://example.com',
      fullPage: false,
      width: 1280,
      height: 720,
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[1]).toEqual({
      type: 'image',
      mimeType: 'image/png',
      data: Buffer.from('fake-png').toString('base64'),
    });
  });

  it('click, fill and evaluate act on the page at the given URL', async () => {
    const url = 'https://example.com/form';
    const events: string[] = [];
    for (const step of ['goto', 'click', 'fill', 'press', 'evaluate'] as const) {
      const value = await mockPage[step]();
      mockPage[step].mockImplementation(async (...args: unknown[]) => {
        events.push(`${step} ${String(args[0])}`);
        return value;
      });
    }

    const clicked = await server.getHandler('browser_click')!({
      url,
      selector: '#go',
      waitAfter: 0,
    });
    expect(events.slice(0, 2)).toEqual([`goto ${url}`, 'click #go']);
    expect(JSON.parse(clicked.content[0].text)).toMatchObject({
      clicked: '#go',
      title: 'Test Page',
      snippet: 'Hello world content',
    });

    events.length = 0;
    const filled = await server.getHandler('browser_fill')!({
      url,
      selector: '#q',
      value: 'x',
      submit: true,
    });
    expect(events.slice(0, 3)).toEqual([`goto ${url}`, 'fill #q', 'press #q']);
    expect(JSON.parse(filled.content[0].text)).toMatchObject({ filled: '#q', submitted: true });

    events.length = 0;
    const evaluated = await server.getHandler('browser_evaluate')!({ url, script: '1 + 1' });
    expect(events).toEqual([`goto ${url}`, 'evaluate 1 + 1']);
    expect(evaluated.content[0].text).toContain('Hello world content');
  });

  it('click, fill and evaluate refuse a private URL', async () => {
    const url = 'http://127.0.0.1:18789/';
    for (const [tool, args] of [
      ['browser_click', { url, selector: '#go', waitAfter: 0 }],
      ['browser_fill', { url, selector: '#q', value: 'x', submit: false }],
      ['browser_evaluate', { url, script: '1' }],
    ] as const) {
      const result = await server.getHandler(tool)!(args);
      expect(result.isError, tool).toBe(true);
    }
    expect(mockPage.goto).not.toHaveBeenCalled();
  });

  it('browser_pdf returns the PDF as an embedded resource', async () => {
    const handler = server.getHandler('browser_pdf')!;
    const result = await handler({ url: 'https://example.com', format: 'A4' });
    expect(result.isError).toBeUndefined();
    expect(result.content[1]).toEqual({
      type: 'resource',
      resource: {
        uri: 'https://example.com',
        mimeType: 'application/pdf',
        blob: Buffer.from('fake-pdf').toString('base64'),
      },
    });
  });
});

describe('BrowserPool', () => {
  const newPool = (maxPages: number) =>
    new BrowserPool({ headless: true, maxPages, timeoutMs: 5000, checkUrl: () => undefined });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('enforces the page limit', async () => {
    const pool = newPool(2);
    const page1 = await pool.getPage();
    await pool.getPage();
    expect(pool.pageCount).toBe(2);
    await expect(pool.getPage()).rejects.toThrow('page limit reached');

    await pool.releasePage(page1);
    await pool.getPage();
    expect(pool.pageCount).toBe(2);
    await pool.shutdown();
  });

  it('launches one browser for concurrent first calls and stays within the limit', async () => {
    const pool = newPool(2);
    const opened = await Promise.allSettled([pool.getPage(), pool.getPage(), pool.getPage()]);
    expect(opened.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
    expect(launch).toHaveBeenCalledTimes(1);
    await pool.shutdown();
    expect(mockBrowser.close).toHaveBeenCalledTimes(1);
  });

  it('works again after a failed launch and a failed page', async () => {
    const pool = newPool(1);
    launch.mockRejectedValueOnce(new Error('no chromium'));
    await expect(pool.getPage()).rejects.toThrow('no chromium');
    mockBrowser.newPage.mockRejectedValueOnce(new Error('crashed'));
    await expect(pool.getPage()).rejects.toThrow('crashed');
    await expect(pool.getPage()).resolves.toBe(mockPage);
    await pool.shutdown();
  });

  it('shutdown closes a browser that was still starting', async () => {
    const pool = newPool(1);
    let started!: (browser: typeof mockBrowser) => void;
    launch.mockReturnValueOnce(new Promise((resolve) => (started = resolve)));
    const starting = pool.getBrowser();
    const stopped = pool.shutdown();
    await vi.waitFor(() => expect(launch).toHaveBeenCalled());
    started(mockBrowser);
    await starting;
    await stopped;
    expect(mockBrowser.close).toHaveBeenCalledTimes(1);
  });

  it('shutdown closes all pages and the browser', async () => {
    const pool = newPool(3);
    await pool.getPage();
    await pool.getPage();
    await pool.shutdown();
    expect(pool.pageCount).toBe(0);
    expect(mockPage.close).toHaveBeenCalledTimes(2);
    expect(mockBrowser.close).toHaveBeenCalledTimes(1);
  });

  it('getBrowserPool returns null when no pool is running', async () => {
    await shutdownBrowserPool();
    expect(getBrowserPool()).toBeNull();
  });
});

// ── Helpers ──────────────────────────────────────────────────────

function createConfig(exposeBrowser: boolean) {
  return {
    enabled: true,
    port: 3001,
    host: '127.0.0.1',
    transport: 'streamable-http',
    autoRegister: false,
    coreUrl: 'http://127.0.0.1:18789',
    exposeFilesystem: false,
    allowedPaths: [],
    exposeWeb: false,
    allowedUrls: [],
    webRateLimitPerMinute: 10,
    exposeWebScraping: false,
    exposeWebSearch: false,
    webSearchProvider: 'duckduckgo',
    exposeBrowser,
    browserEngine: 'playwright',
    browserHeadless: true,
    browserMaxPages: 3,
    browserTimeoutMs: 5000,
    rateLimitPerTool: 30,
    logLevel: 'info',
  } as any;
}
