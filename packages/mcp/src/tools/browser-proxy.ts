/**
 * Browser egress filter — the only way out for the automation browser.
 *
 * Playwright's request interception never sees a redirect hop, a WebSocket or
 * a service worker's request, so a check made there can be walked around.
 * Chromium is therefore pointed at this in-process forward proxy, which checks
 * every connection: first the URL, then the addresses its name resolves to,
 * and it connects to exactly those addresses.
 */

import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { publicLookup } from './web-tools.js';

/** Another proxy the filtered traffic leaves through (a residential proxy, say). */
export interface UpstreamProxy {
  server: string;
  username?: string;
  password?: string;
}

export interface EgressProxyOptions {
  /** Throws when a page may not load this URL. */
  checkUrl: (url: string) => void;
  upstream?: UpstreamProxy;
}

export interface EgressProxy {
  url: string;
  close(): Promise<void>;
}

/** Headers that belong to one connection and must not be passed on. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function endToEndHeaders(message: http.IncomingMessage): http.OutgoingHttpHeaders {
  return Object.fromEntries(
    Object.entries(message.headers).filter(([name]) => !HOP_BY_HOP.has(name))
  );
}

function connectionTarget(url: URL): { host: string; port: number } {
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
  };
}

export async function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  const { checkUrl } = options;
  const upstream = options.upstream ? new URL(options.upstream.server) : null;
  const upstreamAuth: http.OutgoingHttpHeaders = options.upstream?.username
    ? {
        'proxy-authorization': `Basic ${Buffer.from(
          `${decodeURIComponent(options.upstream.username)}:${decodeURIComponent(options.upstream.password ?? '')}`
        ).toString('base64')}`,
      }
    : {};
  const upstreamRequest = upstream?.protocol === 'https:' ? https.request : http.request;

  const sockets = new Set<Duplex>();
  const track = (socket: Duplex): void => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };

  const server = http.createServer((req, res) => {
    // A refused or failed request is dropped rather than answered: an error
    // page from here would load like any other page and read as the site's.
    const drop = (): void => {
      req.socket.destroy();
    };
    let forwarded: http.ClientRequest;
    try {
      const target = new URL(req.url ?? '');
      if (target.protocol !== 'http:') throw new Error('Only http URLs are proxied this way');
      checkUrl(target.href);
      const request = { method: req.method, headers: endToEndHeaders(req) };
      forwarded = upstream
        ? upstreamRequest({
            ...request,
            ...connectionTarget(upstream),
            path: target.href,
            headers: { ...request.headers, ...upstreamAuth },
          })
        : http.request({
            ...request,
            ...connectionTarget(target),
            path: `${target.pathname}${target.search}`,
            lookup: publicLookup,
          });
    } catch {
      drop();
      return;
    }
    forwarded.on('response', (response) => {
      response.on('error', drop);
      try {
        res.writeHead(
          response.statusCode ?? 502,
          response.statusMessage,
          endToEndHeaders(response)
        );
      } catch {
        // Node reads status lines that it refuses to write. Thrown from here, that
        // would let any page end the whole service.
        response.destroy();
        drop();
        return;
      }
      response.pipe(res);
    });
    forwarded.on('error', drop);
    forwarded.on('close', () => {
      if (!res.headersSent) drop(); // an answer that is none, such as an unasked-for 101
    });
    res.on('close', () => forwarded.destroy());
    req.pipe(forwarded);
  });

  // https and WebSocket connections arrive as CONNECT.
  server.on('connect', (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
    track(client);
    const refuse = (): void => {
      client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    };
    client.on('error', () => client.destroy());

    let target: URL;
    try {
      target = new URL(`https://${req.url ?? ''}`);
      checkUrl(target.href);
    } catch {
      refuse();
      return;
    }

    const tunnel = (remote: Duplex, early: Buffer): void => {
      track(remote);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) remote.write(head);
      if (early.length > 0) client.write(early);
      remote.on('error', () => client.destroy());
      remote.on('close', () => client.destroy());
      client.on('close', () => remote.destroy());
      remote.pipe(client);
      client.pipe(remote);
    };

    if (upstream) {
      const authority = `${target.hostname}:${connectionTarget(target).port}`;
      const connect = upstreamRequest({
        ...connectionTarget(upstream),
        method: 'CONNECT',
        path: authority,
        headers: { host: authority, ...upstreamAuth },
      });
      connect.on('connect', (response, remote, early) => {
        if (response.statusCode === 200) {
          tunnel(remote, early);
        } else {
          remote.destroy();
          refuse();
        }
      });
      connect.on('response', (response) => {
        response.destroy();
        refuse();
      });
      connect.on('error', refuse);
      client.on('close', () => connect.destroy());
      connect.end();
      return;
    }

    const remote = net.connect({ ...connectionTarget(target), lookup: publicLookup });
    client.on('close', () => remote.destroy());
    remote.once('error', refuse);
    remote.once('connect', () => {
      remote.off('error', refuse);
      tunnel(remote, Buffer.alloc(0));
    });
  });

  server.on('clientError', (_err, socket) => socket.destroy());

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        })
      );
    },
  };
}
