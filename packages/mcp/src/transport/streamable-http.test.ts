import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerStreamableHttpTransport } from './streamable-http.js';
import { ProxyAuth } from '../auth/proxy-auth.js';
import type { CoreApiClient } from '../core-client.js';

function mockClient(): CoreApiClient {
  return {
    post: vi.fn().mockResolvedValue({
      valid: true,
      authorized: true,
      userId: 'admin',
      role: 'admin',
      permissions: [],
    }),
    get: vi.fn().mockResolvedValue({}),
    delete: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
    healthCheck: vi.fn().mockResolvedValue(true),
  } as unknown as CoreApiClient;
}

describe('streamable-http transport', () => {
  let app: FastifyInstance;
  let mcpServer: McpServer;
  let auth: ProxyAuth;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    mcpServer = new McpServer({ name: 'test', version: '1.0.0' });
    auth = new ProxyAuth(mockClient());
    registerStreamableHttpTransport({ app, mcpServer, auth });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('should reject POST /mcp/v1 without auth', async () => {
    const res = await app.inject({ method: 'POST', url: '/mcp/v1', payload: {} });
    expect(res.statusCode).toBe(401);
  });

  it('should reject POST /mcp/v1 with invalid token', async () => {
    const client = mockClient();
    (client.post as ReturnType<typeof vi.fn>).mockResolvedValue({ valid: false });
    const invalidAuth = new ProxyAuth(client);

    const app2 = Fastify({ logger: false });
    registerStreamableHttpTransport({ app: app2, mcpServer, auth: invalidAuth });
    await app2.ready();

    const res = await app2.inject({
      method: 'POST',
      url: '/mcp/v1',
      headers: { authorization: 'Bearer invalid-token' },
      payload: {},
    });
    expect(res.statusCode).toBe(401);

    await app2.close();
  });

  it('should not call a token invalid while core cannot check it', async () => {
    const log = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const client = mockClient();
    (client.post as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('Too many requests'));
    const app2 = Fastify({ logger: false });
    registerStreamableHttpTransport({ app: app2, mcpServer, auth: new ProxyAuth(client) });
    await app2.ready();

    const res = await app2.inject({
      method: 'POST',
      url: '/mcp/v1',
      headers: { authorization: 'Bearer good-token' },
      payload: {},
    });
    expect(res.statusCode).toBe(503);

    log.mockRestore();
    await app2.close();
  });

  it('should refuse a valid token that lacks mcp:execute', async () => {
    // A viewer's dashboard session is a valid token, but not one that may run tools.
    const client = mockClient();
    (client.post as ReturnType<typeof vi.fn>).mockResolvedValue({
      valid: true,
      authorized: false,
      userId: 'v',
      role: 'viewer',
    });
    const viewerAuth = new ProxyAuth(client);

    const app2 = Fastify({ logger: false });
    registerStreamableHttpTransport({ app: app2, mcpServer, auth: viewerAuth });
    await app2.ready();

    for (const method of ['POST', 'GET'] as const) {
      const res = await app2.inject({
        method,
        url: '/mcp/v1',
        headers: { authorization: 'Bearer viewer-token' },
        ...(method === 'POST' ? { payload: {} } : {}),
      });
      expect(res.statusCode).toBe(403);
    }

    await app2.close();
  });

  it('should reject GET /mcp/v1 without auth', async () => {
    const res = await app.inject({ method: 'GET', url: '/mcp/v1' });
    expect(res.statusCode).toBe(401);
  });

  it('should return 400 on GET /mcp/v1 without session', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/mcp/v1',
      headers: { authorization: 'Bearer valid-token' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('should handle DELETE /mcp/v1 for non-existent session', async () => {
    const res = await app.inject({
      method: 'DELETE',
      url: '/mcp/v1',
      headers: { authorization: 'Bearer valid-token', 'mcp-session-id': 'nonexistent' },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('streamable-http sessions', () => {
  const PROTOCOL = '2025-06-18';
  let app: FastifyInstance;
  let url: string;
  let finishSlowTool: () => void;

  /** Tokens are `<user>`; every user may run tools, except `viewer`. */
  async function start(limits: { idleTimeoutMs?: number; maxSessions?: number } = {}) {
    app = Fastify({ logger: false });
    const post = async (_path: string, { token }: { token: string }) => ({
      valid: token !== 'expired',
      authorized: token !== 'viewer',
      userId: token,
    });
    registerStreamableHttpTransport({
      app,
      auth: new ProxyAuth({ post } as unknown as CoreApiClient),
      createServer: async () => {
        await pause(20);
        const server = new McpServer({ name: 'test', version: '1.0.0' });
        server.registerTool('slow', {}, async () => {
          await new Promise<void>((resolve) => (finishSlowTool = resolve));
          return { content: [{ type: 'text', text: 'finished' }] };
        });
        return server;
      },
      ...limits,
    });
    url = `${await app.listen({ host: '127.0.0.1', port: 0 })}/mcp/v1`;
  }

  afterEach(async () => {
    await app.close();
  });

  function send(method: string, user: string | null, session?: string, body?: unknown) {
    return fetch(url, {
      method,
      headers: {
        accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
        ...(user ? { authorization: `Bearer ${user}` } : {}),
        ...(session ? { 'mcp-session-id': session, 'mcp-protocol-version': PROTOCOL } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify({ jsonrpc: '2.0', ...body }) } : {}),
    });
  }

  const initialize = (user: string) =>
    send('POST', user, undefined, {
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL,
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      },
    });

  async function open(user = 'alice'): Promise<string> {
    const res = await initialize(user);
    expect(res.status).toBe(200);
    await res.text();
    return res.headers.get('mcp-session-id')!;
  }

  /** The status of a request in the session; it counts as use. */
  async function ping(session: string, user = 'alice'): Promise<number> {
    const res = await send('POST', user, session, { id: 2, method: 'ping' });
    await res.text();
    return res.status;
  }

  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('closes an abandoned session, and answers 404 so that the client starts a new one', async () => {
    await start({ idleTimeoutMs: 300 });
    const session = await open();
    expect(await ping(session)).toBe(200);
    await pause(900);
    expect(await ping(session)).toBe(404);
    expect((await send('GET', 'alice', session)).status).toBe(404);
  });

  it('keeps a session with an open stream or a running tool, whatever the time', async () => {
    await start({ idleTimeoutMs: 300 });
    const listening = await open();
    const stream = await send('GET', 'alice', listening);
    expect(stream.status).toBe(200);
    const working = await open();
    const call = send('POST', 'alice', working, {
      id: 3,
      method: 'tools/call',
      params: { name: 'slow', arguments: {} },
    });

    await pause(900);
    expect(await ping(listening)).toBe(200);
    finishSlowTool();
    expect(await (await call).text()).toContain('finished');

    // Once the client goes away, the time starts to count.
    await stream.body!.cancel();
    await pause(900);
    expect(await ping(listening)).toBe(404);
    expect(await ping(working)).toBe(404);
  });

  it('limits the number of sessions by closing the one that was idle the longest', async () => {
    await start({ maxSessions: 2 });
    const first = await open();
    await pause(5);
    const second = await open();
    await pause(5);
    expect(await ping(first)).toBe(200);
    await pause(5);
    const third = await open();
    expect(await ping(second)).toBe(404);
    expect(await ping(first)).toBe(200);
    expect(await ping(third)).toBe(200);
  });

  it('refuses a new session when all the others are busy', async () => {
    await start({ maxSessions: 1 });
    const session = await open();
    const stream = await send('GET', 'alice', session);
    const refused = await initialize('bob');
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: 'Too many active MCP sessions' });
    expect(await ping(session)).toBe(200);
    await stream.body!.cancel();
  });

  it('keeps the limit when many clients start at once', async () => {
    await start({ maxSessions: 2 });
    const answers = await Promise.all(['a', 'b', 'c', 'd', 'e'].map(initialize));
    await Promise.all(answers.map((res) => res.text()));
    expect(answers.map((res) => res.status).sort()).toEqual([200, 200, 503, 503, 503]);
    // Nothing stays reserved afterwards.
    expect(await ping(await open())).toBe(200);
  });

  it('lets only the user who started a session use or end it', async () => {
    await start();
    const session = await open('alice');
    expect((await send('DELETE', null, session)).status).toBe(401);
    expect((await send('DELETE', 'expired', session)).status).toBe(401);
    expect((await send('DELETE', 'viewer', session)).status).toBe(403);
    expect((await send('DELETE', 'bob', session)).status).toBe(404);
    expect((await send('GET', 'bob', session)).status).toBe(404);
    expect(await ping(session, 'bob')).toBe(404);

    expect(await ping(session)).toBe(200);
    expect((await send('DELETE', 'alice', session)).status).toBe(200);
    expect(await ping(session)).toBe(404);
  });

  it('ends open streams when the service stops', async () => {
    await start();
    const stream = await send('GET', 'alice', await open());
    const ended = stream.text();
    await app.close();
    expect(await ended).toBe('');
  });
});
