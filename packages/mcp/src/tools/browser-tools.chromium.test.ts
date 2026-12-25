/**
 * Browser tools against a real Chromium and real HTTP servers on loopback.
 *
 * One local server stands in for a public site; every other address is judged
 * by the real guard. Skipped where Chromium cannot start (its system libraries
 * are missing, or it was never installed), but not in CI, which installs it;
 * browser-proxy.test.ts covers the filter itself without a browser.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import * as dgram from 'node:dgram';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { McpServiceConfig } from '@secureyeoman/shared';

const publicSite = vi.hoisted(() => ({ origin: '' }));
vi.mock('./web-tools.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./web-tools.js')>();
  return {
    ...actual,
    validateUrl: (url: string, config: McpServiceConfig) => {
      const parsed = new URL(url);
      // The egress filter names a tunnel (WebSocket) as https://host:port/.
      return parsed.host === new URL(publicSite.origin).host
        ? parsed
        : actual.validateUrl(url, config);
    },
  };
});

import { createSecretRedactor } from '../middleware/secret-redactor.js';
import { registerBrowserTools, shutdownBrowserPool } from './browser-tools.js';

const launchable = await import('playwright')
  .then(({ chromium }) => chromium.launch())
  .then((browser) => browser.close())
  .then(
    () => true,
    (error: unknown) => {
      if (process.env.CI) throw error;
      return false;
    }
  );

interface Result {
  content: {
    type: string;
    text?: string;
    data?: string;
    resource?: { mimeType: string; blob: string };
  }[];
  isError?: boolean;
}
type Handler = (args: Record<string, unknown>) => Promise<Result>;

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe.skipIf(!launchable)('browser tools in Chromium', { timeout: 60_000 }, () => {
  const tools = new Map<string, Handler>();
  const call = (name: string, args: Record<string, unknown>) => tools.get(name)!(args);
  const text = (result: Result) => result.content[0]!.text ?? '';

  /** What reached the server no page may reach: `<method> <path>`. */
  const internalHits: string[] = [];
  const internal = http.createServer((req, res) => {
    internalHits.push(`${req.method} ${req.url}`);
    res.setHeader('access-control-allow-origin', '*');
    res.end('INTERNAL SECRET');
  });
  internal.on('upgrade', (req, socket) => {
    internalHits.push(`UPGRADE ${req.url}`);
    socket.destroy();
  });
  let internalUrl = '';

  const html = (body: string) => `<!doctype html><title>Site</title><body>${body}</body>`;
  const site = http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://site');
    if (pathname === '/to-internal') {
      res.writeHead(302, { location: `${internalUrl}/redirected` }).end();
      return;
    }
    res.setHeader('content-type', 'text/html');
    const pages: Record<string, string> = {
      '/': 'Home page',
      '/form': '<form action="/result"><input id="q" name="q"><button id="go">Go</button></form>',
      '/result': `Result for ${searchParams.get('q')}`,
      '/script-redirect': '<script>location.href = "/to-internal"</script>',
      '/subresources':
        '<img src="/to-internal"><iframe src="/to-internal"></iframe>' +
        `<script src="${internalUrl}/direct.js"></script><p id="out">pending</p><script>
          const ws = new WebSocket('${internalUrl.replace('http', 'ws')}/socket');
          Promise.allSettled([
            fetch('/to-internal'),
            fetch('${internalUrl}/direct'),
            new Promise((resolve) => { ws.onerror = resolve; ws.onopen = resolve; }),
          ]).then((r) => { out.textContent = 'settled ' + r.map((x) => x.status).join(','); });
        </script>`,
    };
    res.end(html(pages[pathname] ?? 'Unknown page'));
  });

  beforeAll(async () => {
    internalUrl = await listen(internal);
    publicSite.origin = await listen(site);
    registerBrowserTools(
      { registerTool: (name: string, _: unknown, h: Handler) => tools.set(name, h) } as never,
      {
        exposeBrowser: true,
        browserHeadless: true,
        browserMaxPages: 3,
        browserTimeoutMs: 15_000,
        allowedUrls: [],
      } as never,
      {
        rateLimiter: { check: () => ({ allowed: true }) },
        inputValidator: { validate: () => ({ blocked: false }) },
        auditLogger: { wrap: (_n: string, _a: unknown, fn: () => unknown) => fn() },
        secretRedactor: createSecretRedactor(),
      } as never
    );
  });

  afterAll(async () => {
    await shutdownBrowserPool();
    internal.close();
    site.close();
  });

  beforeEach(() => {
    internalHits.length = 0;
  });

  it('loads an allowed page', async () => {
    const result = await call('browser_navigate', { url: publicSite.origin, timeout: 15_000 });
    expect(result.isError, text(result)).toBeUndefined();
    expect(JSON.parse(text(result))).toMatchObject({ title: 'Site', snippet: 'Home page' });
  });

  it('returns an intact picture and PDF', async () => {
    const url = publicSite.origin;
    const shot = await call('browser_screenshot', {
      url,
      fullPage: false,
      width: 640,
      height: 480,
    });
    const png = Buffer.from(shot.content[1]!.data!, 'base64');
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([640, 480]);
    expect(png.subarray(-8, -4).toString()).toBe('IEND');

    const pdf = Buffer.from(
      (await call('browser_pdf', { url, format: 'A4' })).content[1]!.resource!.blob,
      'base64'
    );
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.toString('latin1').trimEnd()).toMatch(/%%EOF$/);
  });

  it('does not follow a redirect to another loopback port', async () => {
    const url = `${publicSite.origin}/to-internal`;
    for (const [tool, args] of [
      ['browser_navigate', { url, timeout: 15_000 }],
      ['browser_screenshot', { url, fullPage: false, width: 800, height: 600 }],
      ['browser_pdf', { url, format: 'A4' }],
      ['browser_evaluate', { url, script: 'document.body.innerText' }],
    ] as const) {
      const result = await call(tool, args);
      expect(result.isError, tool).toBe(true);
      expect(text(result), tool).toContain(`${internalUrl}/redirected`);
      expect(text(result), tool).toContain('blocked');
    }
    expect(internalHits).toEqual([]);
  });

  it('does not let a script take the page there either', async () => {
    const result = await call('browser_evaluate', {
      url: `${publicSite.origin}/`,
      script: `fetch('/to-internal').then((r) => r.text(), () => 'refused')`,
    });
    expect(text(result)).toBe('refused');

    const navigated = await call('browser_navigate', {
      url: `${publicSite.origin}/script-redirect`,
      waitFor: 'body',
      timeout: 15_000,
    });
    expect(text(navigated)).not.toContain('INTERNAL SECRET');
    expect(internalHits).toEqual([]);
  });

  it('keeps images, frames, scripts, fetches and WebSockets away from private hosts', async () => {
    const result = await call('browser_navigate', {
      url: `${publicSite.origin}/subresources`,
      waitFor: 'text=settled',
      timeout: 15_000,
    });
    expect(result.isError, text(result)).toBeUndefined();
    expect(text(result)).toContain('settled rejected,rejected,fulfilled');
    expect(internalHits).toEqual([]);
  });

  it('sends no WebRTC packets past the filter', async () => {
    let packets = 0;
    const stun = dgram.createSocket('udp4').on('message', () => packets++);
    await new Promise<void>((resolve) => stun.bind(0, '127.0.0.1', resolve));
    try {
      const result = await call('browser_evaluate', {
        url: publicSite.origin,
        script: `(async () => {
          const pc = new RTCPeerConnection({
            iceServers: [{ urls: 'stun:127.0.0.1:${stun.address().port}' }],
          });
          pc.createDataChannel('x');
          await pc.setLocalDescription(await pc.createOffer());
          await new Promise((resolve) => setTimeout(resolve, 1500));
          return pc.connectionState;
        })()`,
      });
      expect(result.isError, text(result)).toBeUndefined();
      expect(packets).toBe(0);
    } finally {
      stun.close();
    }
  });

  it('clicks and fills on the page at the given URL and returns the outcome', async () => {
    const url = `${publicSite.origin}/form`;
    const clicked = await call('browser_click', { url, selector: '#go', waitAfter: 500 });
    expect(JSON.parse(text(clicked))).toMatchObject({
      url: `${publicSite.origin}/result?q=`,
      snippet: 'Result for',
    });

    const filled = await call('browser_fill', { url, selector: '#q', value: 'tea', submit: true });
    expect(JSON.parse(text(filled))).toMatchObject({
      url: `${publicSite.origin}/result?q=tea`,
      snippet: 'Result for tea',
    });
  });
});
