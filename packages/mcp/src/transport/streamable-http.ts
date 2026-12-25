/**
 * Streamable HTTP Transport — primary MCP transport using POST /mcp/v1.
 *
 * Follows the MCP SDK's per-session server pattern: each `initialize` request
 * creates a new McpServer + StreamableHTTPServerTransport pair.  Subsequent
 * requests reuse the session via the `mcp-session-id` header, which only the
 * user who started it may do. Clients often leave without ending their session,
 * so idle ones are closed and their number is limited; a client that comes back
 * gets a 404, upon which it starts a new session.
 */

import type { ServerResponse } from 'node:http';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toolRefusal, type AuthResult, type ProxyAuth } from '../auth/proxy-auth.js';

export interface StreamableHttpOptions {
  app: FastifyInstance;
  auth: ProxyAuth;
  /** Factory that creates a fresh McpServer with all tools/resources/prompts registered. */
  createServer: () => Promise<McpServer>;
  /** Close a session that has had no open request for this long. */
  idleTimeoutMs?: number;
  /** At this number, the session that has been idle the longest makes room for a new one. */
  maxSessions?: number;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  userId: string | undefined;
  /** Unfinished requests, including a stream that the client listens to. */
  openRequests: number;
  lastUsed: number;
}

const SWEEP_INTERVAL_MS = 60_000;

export function registerStreamableHttpTransport(opts: StreamableHttpOptions): void {
  const { app, auth, createServer, idleTimeoutMs = 30 * 60_000, maxSessions = 100 } = opts;

  const sessions = new Map<string, Session>();
  /** Sessions being created. They count as well, or a burst would pass the limit. */
  const starting = new Set<StreamableHTTPServerTransport>();

  /** The caller, or undefined when the request has been refused. */
  async function authenticate(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<AuthResult | undefined> {
    const token = auth.extractToken(request.headers.authorization);
    if (!token) {
      reply.code(401).send({ error: 'Missing authentication credentials' });
      return undefined;
    }

    const authResult = await auth.verify(token);
    const refusal = toolRefusal(authResult);
    if (refusal) {
      reply.code(refusal.status).send({ error: refusal.error });
      return undefined;
    }
    return authResult;
  }

  function findSession(id: string | undefined, caller: AuthResult): Session | undefined {
    const session = id === undefined ? undefined : sessions.get(id);
    return session?.userId === caller.userId ? session : undefined;
  }

  /** Keep the session for as long as the request lasts. */
  function trackRequest(session: Session, res: ServerResponse): void {
    session.lastUsed = Date.now();
    if (res.closed) return;
    session.openRequests++;
    res.once('close', () => {
      session.openRequests--;
      session.lastUsed = Date.now();
    });
  }

  async function closeSession(id: string, session: Session): Promise<void> {
    sessions.delete(id);
    await session.server.close(); // closes the transport too
  }

  function idleSessions(): [string, Session][] {
    return [...sessions]
      .filter(([, session]) => session.openRequests === 0)
      .sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
  }

  const sweep = setInterval(
    () => {
      const oldest = Date.now() - idleTimeoutMs;
      for (const [id, session] of idleSessions()) {
        if (session.lastUsed <= oldest) void closeSession(id, session);
      }
    },
    Math.min(SWEEP_INTERVAL_MS, idleTimeoutMs)
  );
  sweep.unref();

  // Before the HTTP server closes, because that waits for the open streams.
  app.addHook('preClose', async () => {
    clearInterval(sweep);
    await Promise.all([...sessions].map(([id, session]) => closeSession(id, session)));
  });

  app.post('/mcp/v1', async (request: FastifyRequest, reply: FastifyReply) => {
    const caller = await authenticate(request, reply);
    if (!caller) return reply;

    const body = request.body as Record<string, unknown>;
    const res = reply.raw;
    const req = request.raw;
    res.setHeader('Content-Type', 'application/json');

    const sessionId = request.headers['mcp-session-id'] as string | undefined;

    try {
      if (sessionId) {
        // ── Existing session ──
        const session = findSession(sessionId, caller);
        if (!session) {
          return reply.code(404).send({
            jsonrpc: '2.0',
            error: { code: -32001, message: 'Session not found' },
            id: null,
          });
        }
        trackRequest(session, res);
        await session.transport.handleRequest(req, res, body);
      } else if (isInitializeRequest(body)) {
        // ── New session: create server + transport ──
        const isFull = sessions.size + starting.size >= maxSessions;
        const longestIdle = isFull ? idleSessions()[0] : undefined;
        if (isFull && !longestIdle) {
          return reply.code(503).send({ error: 'Too many active MCP sessions' });
        }
        let server: McpServer;
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (sid: string) => {
            const session: Session = {
              transport,
              server,
              userId: caller.userId,
              openRequests: 0,
              lastUsed: 0,
            };
            starting.delete(transport);
            sessions.set(sid, session);
            trackRequest(session, res);
          },
        });
        starting.add(transport);

        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid) sessions.delete(sid);
        };

        try {
          if (longestIdle) await closeSession(...longestIdle);
          server = await createServer();
          await server.connect(transport);
          await transport.handleRequest(req, res, body);
        } finally {
          starting.delete(transport);
        }
      } else {
        // ── Invalid: no session ID and not an initialize request ──
        if (!res.headersSent) {
          return reply.code(400).send({
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: 'Bad Request: No valid session ID provided',
            },
            id: null,
          });
        }
      }
    } catch {
      if (!res.headersSent) {
        return reply.code(500).send({ error: 'Transport error' });
      }
    }
  });

  // Handle GET for SSE streams (resumability)
  app.get('/mcp/v1', async (request: FastifyRequest, reply: FastifyReply) => {
    const caller = await authenticate(request, reply);
    if (!caller) return reply;

    const sessionId = request.headers['mcp-session-id'] as string | undefined;
    if (!sessionId) {
      return reply.code(400).send({ error: 'No active session. Send a POST to initialize.' });
    }
    const session = findSession(sessionId, caller);
    if (!session) return reply.code(404).send({ error: 'Session not found' });

    const res = reply.raw;
    const req = request.raw;
    try {
      // Notices a client that is gone without having closed the connection.
      req.socket.setKeepAlive(true, SWEEP_INTERVAL_MS);
      trackRequest(session, res);
      await session.transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) {
        return reply.code(500).send({ error: 'Transport error' });
      }
    }
  });

  // Handle DELETE for session cleanup
  app.delete('/mcp/v1', async (request: FastifyRequest, reply: FastifyReply) => {
    const caller = await authenticate(request, reply);
    if (!caller) return reply;

    const sessionId = request.headers['mcp-session-id'] as string | undefined;
    const session = findSession(sessionId, caller);
    if (!sessionId || !session) return reply.code(404).send({ error: 'Session not found' });
    await closeSession(sessionId, session);
    return reply.code(200).send({ message: 'Session closed' });
  });
}
