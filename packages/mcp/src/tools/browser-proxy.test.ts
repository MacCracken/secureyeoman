/**
 * Browser egress filter — tested with real HTTP servers and sockets on loopback.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import { startEgressProxy, type EgressProxy } from './browser-proxy.js';
import { validateUrl } from './web-tools.js';

const config = { allowedUrls: [] } as never;

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** One request through the proxy, as a browser sends it; rejects when dropped. */
function viaProxy(proxy: string, url: string, headers: Record<string, string> = {}) {
  return new Promise<Reply>((resolve, reject) => {
    const { hostname, port } = new URL(proxy);
    const req = http.get(
      { host: hostname, port, path: url, headers: { host: new URL(url).host, ...headers } },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }
    );
    req.on('error', reject);
  });
}

/** Follow redirects through the proxy, as a browser does on its own. */
async function browse(proxy: string, url: string): Promise<Reply> {
  const reply = await viaProxy(proxy, url);
  const { location } = reply.headers;
  return location ? browse(proxy, new URL(location, url).href) : reply;
}

/** The first line a CONNECT gets back, plus what the tunnel then answers. */
function connect(proxy: string, authority: string, payload = ''): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(new URL(proxy).port), '127.0.0.1');
    let received = '';
    socket.on('data', (chunk) => {
      received += chunk.toString();
      if (payload && received.includes('200 Connection Established\r\n\r\n')) {
        socket.write(payload);
        payload = '';
      }
    });
    socket.on('close', () => resolve(received));
    socket.on('error', reject);
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
  });
}

describe('startEgressProxy', () => {
  const internalHits: string[] = [];
  const internal = http.createServer((req, res) => {
    internalHits.push(req.url ?? '');
    res.end('INTERNAL SECRET');
  });
  const site = http.createServer((req, res) => {
    if (req.url === '/to-internal') {
      res.writeHead(302, { location: `${internalUrl}/latest/meta-data/` }).end();
    } else if (req.url === '/to-page') {
      res.writeHead(302, { location: '/page' }).end();
    } else {
      res.writeHead(200, { 'set-cookie': ['a=1', 'b=2'], connection: 'close' });
      res.end(`hello ${req.method} ${JSON.stringify(req.headers)}`);
    }
  });
  let internalUrl = '';
  let siteUrl = '';
  let proxy: EgressProxy;

  beforeAll(async () => {
    internalUrl = await listen(internal);
    siteUrl = await listen(site);
    proxy = await startEgressProxy({
      // The site under test stands in for a public one; the real guard judges the rest.
      checkUrl: (url) => {
        if (new URL(url).port !== new URL(siteUrl).port) validateUrl(url, config);
      },
    });
  });

  afterAll(async () => {
    await proxy.close();
    internal.close();
    site.close();
  });

  it('passes an allowed request on without the proxy headers', async () => {
    const reply = await viaProxy(proxy.url, `${siteUrl}/page`, {
      'proxy-connection': 'keep-alive',
      'x-kept': 'yes',
    });
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('hello GET');
    expect(reply.body).toContain('"x-kept":"yes"');
    expect(reply.body).not.toContain('proxy-connection');
    expect(reply.headers['set-cookie']).toEqual(['a=1', 'b=2']);
  });

  it('follows a redirect inside the allowed site', async () => {
    expect((await browse(proxy.url, `${siteUrl}/to-page`)).body).toContain('hello');
  });

  it('refuses the redirect hop to another loopback port', async () => {
    await expect(browse(proxy.url, `${siteUrl}/to-internal`)).rejects.toThrow();
    expect(internalHits).toEqual([]);
  });

  it('refuses a tunnel to a private address and opens one to an allowed site', async () => {
    const { host } = new URL(internalUrl);
    expect(await connect(proxy.url, host)).toMatch(/^HTTP\/1\.1 403 /);
    expect(await connect(proxy.url, '169.254.169.254:443')).toMatch(/^HTTP\/1\.1 403 /);
    expect(internalHits).toEqual([]);

    const reply = await connect(
      proxy.url,
      new URL(siteUrl).host,
      'GET /page HTTP/1.1\r\nHost: site\r\nConnection: close\r\n\r\n'
    );
    expect(reply).toContain('200 Connection Established');
    expect(reply).toContain('hello GET');
  });

  it('refuses a name that resolves to a private address', async () => {
    const open = await startEgressProxy({ checkUrl: () => undefined });
    try {
      const { port } = new URL(internalUrl);
      await expect(viaProxy(open.url, `http://localhost:${port}/`)).rejects.toThrow();
      expect(await connect(open.url, `localhost:${port}`)).toMatch(/^HTTP\/1\.1 403 /);
      expect(internalHits).toEqual([]);
    } finally {
      await open.close();
    }
  });

  it.each([
    ['an impossible status code', 'HTTP/1.1 099 Odd\r\nContent-Length: 2\r\n\r\nhi'],
    ['control characters', 'HTTP/1.1 200 O\x01K\r\nContent-Length: 2\r\n\r\nhi'],
    ['an unasked-for upgrade', 'HTTP/1.1 101 X\r\nConnection: upgrade\r\nUpgrade: x\r\n\r\n'],
  ])('drops an answer with %s and goes on', async (_what, answer) => {
    const odd = net.createServer((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => socket.end(answer));
    });
    await new Promise<void>((resolve) => odd.listen(0, '127.0.0.1', resolve));
    const lenient = await startEgressProxy({ checkUrl: () => undefined });
    try {
      const url = `http://127.0.0.1:${(odd.address() as AddressInfo).port}/`;
      await expect(viaProxy(lenient.url, url)).rejects.toThrow();
      expect((await viaProxy(lenient.url, `${siteUrl}/page`)).status).toBe(200);
    } finally {
      await lenient.close();
      odd.close();
    }
  });

  it('is not a web server of its own', async () => {
    await expect(viaProxy(proxy.url, `${proxy.url}/`)).rejects.toThrow();
  });

  it('sends allowed traffic through the upstream proxy, credentials included', async () => {
    const seen: { url?: string; auth?: string }[] = [];
    const upstream = http.createServer((req, res) => {
      seen.push({ url: req.url, auth: req.headers['proxy-authorization'] });
      res.end('via upstream');
    });
    upstream.on('connect', (req, socket) => {
      seen.push({ url: req.url, auth: req.headers['proxy-authorization'] });
      socket.end('HTTP/1.1 200 OK\r\n\r\ntunnelled');
    });
    const server = await listen(upstream);
    const chained = await startEgressProxy({
      checkUrl: (url) => {
        validateUrl(url, config);
      },
      upstream: { server, username: 'zone%40a', password: 'p%3Aw' },
    });
    try {
      const auth = `Basic ${Buffer.from('zone@a:p:w').toString('base64')}`;
      const reply = await viaProxy(chained.url, 'http://site.example/x?y=1');
      expect(reply.body).toBe('via upstream');
      expect(await connect(chained.url, 'site.example:443')).toContain('tunnelled');
      expect(seen).toEqual([
        { url: 'http://site.example/x?y=1', auth },
        { url: 'site.example:443', auth },
      ]);

      await expect(viaProxy(chained.url, 'http://169.254.169.254/')).rejects.toThrow();
      expect(await connect(chained.url, '127.0.0.1:443')).toMatch(/^HTTP\/1\.1 403 /);
      expect(seen).toHaveLength(2);
    } finally {
      await chained.close();
      upstream.close();
    }
  });
});
