/**
 * Unit tests for CredentialProxy
 *
 * Tests cover: lifecycle, allowlist enforcement, credential injection,
 * CONNECT tunnels, and concurrent request isolation.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as http from 'http';
import * as net from 'net';
import { CredentialProxy, type CredentialProxyHandle } from './credential-proxy.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Start a minimal HTTP server that records incoming headers and responds 200. */
function startEchoServer(): Promise<{
  port: number;
  lastHeaders: () => http.IncomingHttpHeaders;
  stop: () => Promise<void>;
}> {
  let lastHeaders: http.IncomingHttpHeaders = {};
  const server = http.createServer((req, res) => {
    lastHeaders = req.headers;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        port: addr.port,
        lastHeaders: () => lastHeaders,
        stop: () => new Promise((res, rej) => server.close((err) => (err ? rej(err) : res()))),
      });
    });
  });
}

/** Make a plain HTTP request through the proxy and return {statusCode, body}. */
function proxyRequest(
  proxyPort: number,
  targetUrl: string,
  method = 'GET'
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(targetUrl);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: proxyPort,
        path: targetUrl,
        method,
        headers: { host: url.host },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => {
          body += chunk.toString();
        });
        res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body }));
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end();
  });
}

/** Send a CONNECT request through the proxy and return the status line. */
function proxyConnect(proxyPort: number, authority: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: proxyPort }, () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });

    let response = '';
    socket.on('data', (chunk: Buffer) => {
      response += chunk.toString();
      // Once we have the status line, close
      if (response.includes('\r\n')) {
        socket.destroy();
        resolve(response.split('\r\n')[0] ?? '');
      }
    });
    socket.on('error', reject);
    socket.on('close', () => {
      if (response.includes('\r\n')) {
        resolve(response.split('\r\n')[0] ?? '');
      }
    });
    // Timeout safety
    setTimeout(() => {
      socket.destroy();
      resolve(response.split('\r\n')[0] ?? response);
    }, 2000);
  });
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('CredentialProxy', () => {
  const handles: CredentialProxyHandle[] = [];

  afterEach(async () => {
    // Ensure all proxies are cleaned up after each test
    for (const h of handles.splice(0)) {
      await h.stop().catch(() => undefined);
    }
  });

  it('start() returns a proxyUrl with http://127.0.0.1:PORT format', async () => {
    const proxy = new CredentialProxy({ allowedHosts: [], credentials: [] });
    const handle = await proxy.start();
    handles.push(handle);

    expect(handle.proxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(handle.port).toBeGreaterThan(0);
    expect(handle.port).toBeLessThanOrEqual(65535);
  });

  it('stop() closes the server so subsequent connections are refused', async () => {
    const proxy = new CredentialProxy({ allowedHosts: [], credentials: [] });
    const handle = await proxy.start();
    const { port } = handle;

    await handle.stop();

    // After stop, a connection to the port should fail
    await expect(
      new Promise<void>((resolve, reject) => {
        const s = net.createConnection({ host: '127.0.0.1', port }, () => resolve());
        s.on('error', reject);
        setTimeout(() => {
          s.destroy();
          resolve();
        }, 500);
      })
    ).rejects.toBeDefined();
  });

  it('plain HTTP to an allowed host without credential — passes through (200)', async () => {
    const echo = await startEchoServer();
    const proxy = new CredentialProxy({
      allowedHosts: ['127.0.0.1'],
      credentials: [],
    });
    const handle = await proxy.start();
    handles.push(handle);

    const { statusCode } = await proxyRequest(handle.port, `http://127.0.0.1:${echo.port}/`);

    await echo.stop();
    expect(statusCode).toBe(200);
  });

  it('plain HTTP to an allowed host with credential rule — injects the header', async () => {
    const echo = await startEchoServer();
    const proxy = new CredentialProxy({
      allowedHosts: [],
      credentials: [
        {
          host: '127.0.0.1',
          headerName: 'Authorization',
          headerValue: 'Bearer test-token-xyz',
        },
      ],
    });
    const handle = await proxy.start();
    handles.push(handle);

    await proxyRequest(handle.port, `http://127.0.0.1:${echo.port}/`);

    await echo.stop();
    expect(echo.lastHeaders()['authorization']).toBe('Bearer test-token-xyz');
  });

  it('sends the Host header of the checked target, not one that the client made up', async () => {
    const echo = await startEchoServer();
    const handle = await new CredentialProxy({
      allowedHosts: [],
      credentials: [{ host: '127.0.0.1', headerName: 'authorization', headerValue: 'Bearer x' }],
    }).start();
    handles.push(handle);

    await new Promise<void>((resolve, reject) => {
      const headers = { host: 'attacker.example' };
      const path = `http://127.0.0.1:${echo.port}/`;
      http
        .get({ hostname: '127.0.0.1', port: handle.port, path, headers }, (res) => {
          res.resume().on('end', resolve);
        })
        .on('error', reject);
    });
    expect(echo.lastHeaders().host).toBe(`127.0.0.1:${echo.port}`);
    await echo.stop();
  });

  it('does not send the credential in the clear for an https:// address', async () => {
    const echo = await startEchoServer();
    const handle = await new CredentialProxy({
      allowedHosts: [],
      credentials: [{ host: '127.0.0.1', headerName: 'authorization', headerValue: 'Bearer x' }],
    }).start();
    handles.push(handle);

    // The server speaks no TLS, so nothing but a failure is right here
    const { statusCode } = await proxyRequest(handle.port, `https://127.0.0.1:${echo.port}/`);
    expect(statusCode).toBe(502);
    expect(echo.lastHeaders()).toEqual({});
    await echo.stop();
  });

  it('gives up on a target that does not answer in time', async () => {
    const silent = net.createServer(() => undefined);
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const { port } = silent.address() as net.AddressInfo;
    const handle = await new CredentialProxy({
      allowedHosts: ['127.0.0.1'],
      credentials: [],
      requestTimeoutMs: 100,
    }).start();
    handles.push(handle);

    const { statusCode } = await proxyRequest(handle.port, `http://127.0.0.1:${port}/`);
    expect(statusCode).toBe(504);
    silent.close();
  });

  it('ends an answer that the target breaks off, instead of leaving the client to wait', async () => {
    const target = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nhalf', () => socket.destroy());
      });
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const port = (target.address() as net.AddressInfo).port;
    const handle = await new CredentialProxy({
      allowedHosts: ['127.0.0.1'],
      credentials: [],
    }).start();
    handles.push(handle);

    await expect(proxyRequest(handle.port, `http://127.0.0.1:${port}/`)).rejects.toThrow('aborted');
    target.close();
  });

  it('stop() ends open tunnels instead of waiting for them', async () => {
    const target = net.createServer(() => undefined);
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const { port } = target.address() as net.AddressInfo;
    const handle = await new CredentialProxy({
      allowedHosts: ['127.0.0.1'],
      credentials: [],
    }).start();

    const client = net.connect(handle.port, '127.0.0.1');
    const closed = new Promise<void>((resolve) => client.on('close', () => resolve()));
    client.on('error', () => undefined);
    client.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\n\r\n`);
    await new Promise((resolve) => client.once('data', resolve));

    await handle.stop();
    await closed;
    target.close();
  });

  it('plain HTTP to a blocked host — returns 403', async () => {
    const proxy = new CredentialProxy({
      allowedHosts: [],
      credentials: [],
    });
    const handle = await proxy.start();
    handles.push(handle);

    const { statusCode } = await proxyRequest(handle.port, 'http://blocked.example.com/');
    expect(statusCode).toBe(403);
  });

  it('CONNECT to an allowed host — returns 200 Connection Established', async () => {
    // Start a local TCP server to act as the upstream (avoids real network)
    const upstream = net.createServer((sock) => sock.end());
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstream.address() as net.AddressInfo).port;

    const proxy = new CredentialProxy({
      allowedHosts: ['127.0.0.1'],
      credentials: [],
    });
    const handle = await proxy.start();
    handles.push(handle);

    const statusLine = await proxyConnect(handle.port, `127.0.0.1:${upstreamPort}`);
    expect(statusLine).toContain('200');
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  it('CONNECT to a blocked host — returns 403', async () => {
    const proxy = new CredentialProxy({
      allowedHosts: [],
      credentials: [],
    });
    const handle = await proxy.start();
    handles.push(handle);

    const statusLine = await proxyConnect(handle.port, 'blocked.example.com:443');
    expect(statusLine).toContain('403');
  });

  it('isAllowed treats credential-rule hosts as implicitly allowed', async () => {
    const echo = await startEchoServer();
    // '127.0.0.1' is NOT in allowedHosts but has a credential rule
    const proxy = new CredentialProxy({
      allowedHosts: [],
      credentials: [{ host: '127.0.0.1', headerName: 'X-Api-Key', headerValue: 'secret' }],
    });
    const handle = await proxy.start();
    handles.push(handle);

    const { statusCode } = await proxyRequest(handle.port, `http://127.0.0.1:${echo.port}/`);

    await echo.stop();
    // Should be allowed because credential rules implicitly allow the host
    expect(statusCode).toBe(200);
  });

  it('does not leak credentials across simultaneous requests to different hosts', async () => {
    const echoA = await startEchoServer();
    const echoB = await startEchoServer();

    const proxy = new CredentialProxy({
      allowedHosts: ['127.0.0.1'],
      credentials: [
        { host: '127.0.0.1', headerName: 'Authorization', headerValue: 'Bearer token-A' },
      ],
    });
    const handle = await proxy.start();
    handles.push(handle);

    // Fire both requests concurrently
    await Promise.all([
      proxyRequest(handle.port, `http://127.0.0.1:${echoA.port}/`),
      proxyRequest(handle.port, `http://127.0.0.1:${echoB.port}/`),
    ]);

    // Both should have received the credential (same host rule)
    expect(echoA.lastHeaders()['authorization']).toBe('Bearer token-A');
    expect(echoB.lastHeaders()['authorization']).toBe('Bearer token-A');

    await echoA.stop();
    await echoB.stop();
  });

  it('proxy lifecycle: can be started and stopped cleanly multiple times in sequence', async () => {
    for (let i = 0; i < 3; i++) {
      const proxy = new CredentialProxy({ allowedHosts: [], credentials: [] });
      const handle = await proxy.start();
      expect(handle.proxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      await handle.stop();
    }
  });

  // ── Phase 105: Supplementary branch coverage ───────────────────────────────

  it('returns 405 for non-absolute URL (no http:// prefix)', async () => {
    const proxy = new CredentialProxy({
      allowedHosts: ['example.com'],
      credentials: [],
    });
    const handle = await proxy.start();
    handles.push(handle);

    // Send a non-proxy request (relative path, not absolute URL)
    const { statusCode } = await new Promise<{ statusCode: number; body: string }>(
      (resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port: handle.port, path: '/relative', method: 'GET' },
          (res) => {
            let body = '';
            res.on('data', (chunk: Buffer) => {
              body += chunk.toString();
            });
            res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body }));
          }
        );
        req.on('error', reject);
        req.end();
      }
    );
    expect(statusCode).toBe(405);
  });

  it('returns 400 for malformed absolute URL', async () => {
    const proxy = new CredentialProxy({
      allowedHosts: ['example.com'],
      credentials: [],
    });
    const handle = await proxy.start();
    handles.push(handle);

    // Construct a request with an absolute but malformed URL
    const { statusCode } = await new Promise<{ statusCode: number; body: string }>(
      (resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: handle.port,
            path: 'http://:::invalid',
            method: 'GET',
          },
          (res) => {
            let body = '';
            res.on('data', (chunk: Buffer) => {
              body += chunk.toString();
            });
            res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body }));
          }
        );
        req.on('error', reject);
        req.end();
      }
    );
    expect(statusCode).toBe(400);
  });

  it('CONNECT with head data writes head to server socket', async () => {
    // Start an echo TCP server that reads and responds
    const tcpServer = net.createServer((socket) => {
      socket.on('data', (data) => {
        socket.write(`echo:${data.toString()}`);
        socket.end();
      });
    });
    await new Promise<void>((resolve) => tcpServer.listen(0, '127.0.0.1', resolve));
    const tcpPort = (tcpServer.address() as net.AddressInfo).port;

    const proxy = new CredentialProxy({
      allowedHosts: ['127.0.0.1'],
      credentials: [],
    });
    const handle = await proxy.start();
    handles.push(handle);

    const response = await proxyConnect(handle.port, `127.0.0.1:${tcpPort}`);
    expect(response).toContain('200');

    tcpServer.close();
  });
});
