/**
 * Credential Proxy — Outbound HTTP/HTTPS proxy that injects Authorization headers
 * for known hosts and enforces an allowlist on all outbound connections.
 *
 * The proxy runs in the **parent** process. Sandboxed child processes receive only
 * `http_proxy=http://127.0.0.1:PORT` — never the raw credential value.
 *
 * See: docs/adr/099-sandbox-credential-proxy.md
 */

import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import { pipeline } from 'stream';
import type { IncomingMessage, ServerResponse } from 'http';

export interface CredentialRule {
  host: string;
  headerName: string;
  headerValue: string;
}

export interface CredentialProxyConfig {
  allowedHosts: string[];
  credentials: CredentialRule[];
  requestTimeoutMs?: number;
}

export interface CredentialProxyHandle {
  proxyUrl: string;
  port: number;
  stop(): Promise<void>;
}

export class CredentialProxy {
  constructor(private readonly config: CredentialProxyConfig) {}

  /**
   * Start the proxy server on an OS-assigned ephemeral port bound to 127.0.0.1.
   * Returns a handle with the proxy URL and a stop() method.
   */
  async start(): Promise<CredentialProxyHandle> {
    // Build lookup structures once at start time
    const allowedSet = new Set<string>(this.config.allowedHosts);
    const credMap = new Map<string, CredentialRule>();
    for (const cred of this.config.credentials) {
      credMap.set(cred.host, cred);
      // Credential-rule hosts are implicitly allowed (plan spec)
      allowedSet.add(cred.host);
    }

    const timeoutMs = this.config.requestTimeoutMs ?? 10000;

    // ── Plain HTTP handler ─────────────────────────────────────────────
    const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
      const rawUrl = req.url ?? '';

      // Proxy requests arrive with an absolute URL; anything else is not a valid
      // plain-HTTP proxy request.
      if (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://')) {
        res.writeHead(405);
        res.end('Method Not Allowed');
        return;
      }

      let targetUrl: URL;
      try {
        targetUrl = new URL(rawUrl);
      } catch {
        res.writeHead(400);
        res.end('Bad Request');
        return;
      }

      const host = targetUrl.hostname;

      if (!allowedSet.has(host)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      // Build outgoing headers: copy incoming, inject credential if known host
      // The Host header names the checked target, not one of the client's choice: a server that
      // hosts several sites would give the credential to another of them.
      const outgoing: http.OutgoingHttpHeaders = { ...req.headers, host: targetUrl.host };
      const cred = credMap.get(host);
      if (cred) {
        outgoing[cred.headerName.toLowerCase()] = cred.headerValue;
      }
      // Strip hop-by-hop proxy headers
      delete outgoing['proxy-connection'];
      delete outgoing['proxy-authorization'];

      // Some clients send https:// addresses here instead of opening a tunnel. The credential
      // must not leave in the clear for them.
      const secure = targetUrl.protocol === 'https:';
      const port = targetUrl.port ? parseInt(targetUrl.port, 10) : secure ? 443 : 80;
      const path = (targetUrl.pathname || '/') + targetUrl.search;

      const proxyReq = (secure ? https : http).request(
        {
          hostname: targetUrl.hostname,
          port,
          path,
          method: req.method,
          headers: outgoing,
          timeout: timeoutMs,
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers);
          // Unlike pipe() this ends the answer when the target breaks off in the middle of it
          pipeline(proxyRes, res, () => {});
        }
      );

      let timedOut = false;
      proxyReq.on('timeout', () => {
        timedOut = true;
        proxyReq.destroy(new Error('Upstream timeout'));
      });
      proxyReq.on('error', () => {
        if (res.headersSent) {
          // Without this the client would wait for the rest of the answer
          res.destroy();
          return;
        }
        res.writeHead(timedOut ? 504 : 502);
        res.end(timedOut ? 'Gateway Timeout' : 'Bad Gateway');
      });

      req.pipe(proxyReq, { end: true });
    });

    // ── CONNECT (HTTPS tunnel) handler ────────────────────────────────
    // The server no longer knows a connection once it is a tunnel, so stop() needs this list
    const tunnels = new Set<net.Socket>();
    server.on('connect', (req: IncomingMessage, clientSocket: net.Socket, head: Buffer) => {
      const authority = req.url ?? '';
      const colonIdx = authority.lastIndexOf(':');
      const host = colonIdx !== -1 ? authority.slice(0, colonIdx) : authority;
      const portStr = colonIdx !== -1 ? authority.slice(colonIdx + 1) : '443';
      const port = parseInt(portStr, 10) || 443;

      if (!allowedSet.has(host)) {
        clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        clientSocket.destroy();
        return;
      }

      const serverSocket = net.createConnection({ host, port }, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) {
          serverSocket.write(head);
        }
        serverSocket.pipe(clientSocket, { end: true });
        clientSocket.pipe(serverSocket, { end: true });
      });
      for (const socket of [clientSocket, serverSocket]) {
        tunnels.add(socket);
        socket.on('close', () => tunnels.delete(socket));
      }

      serverSocket.on('error', () => {
        if (!clientSocket.destroyed) {
          clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          clientSocket.destroy();
        }
      });

      clientSocket.on('error', () => {
        if (!serverSocket.destroyed) {
          serverSocket.destroy();
        }
      });
    });

    // ── Start listening ────────────────────────────────────────────────
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });

    const address = server.address() as net.AddressInfo;
    const port = address.port;
    const proxyUrl = `http://127.0.0.1:${port}`;

    return {
      proxyUrl,
      port,
      stop(): Promise<void> {
        return new Promise((resolve, reject) => {
          server.close((err) => {
            if (err) reject(err);
            else resolve();
          });
          server.closeAllConnections();
          for (const socket of tunnels) socket.destroy();
        });
      },
    };
  }
}
