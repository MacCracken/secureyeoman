/**
 * Test support: a core service behind a stubbed fetch, and an MCP client that
 * talks to a server with only the tools, resources or prompts under test.
 * Requests go through the real CoreApiClient and the real schema validation.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { vi } from 'vitest';
import { CoreApiClient } from '../core-client.js';
import type { ToolMiddleware } from '../tools/index.js';

export interface SeenRequest {
  method: string;
  /** Path as sent, without the query. */
  path: string;
  query: Record<string, string>;
  /** Parsed JSON, or the FormData. */
  body: any;
}

/** A JSON body, a finished Response, or a function that makes one of these. */
type Answer = unknown;

const NOT_ROUTED = '{"error":"Not Found","statusCode":404}';

/**
 * Stub fetch with a core that serves `routes` ("GET /api/v1/x" → answer) and
 * answers everything else as sy-core does. Undo with vi.unstubAllGlobals().
 */
export function fakeCore(routes: Record<string, Answer> = {}): {
  client: CoreApiClient;
  requests: SeenRequest[];
} {
  const requests: SeenRequest[] = [];
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input);
    const request = {
      method: init.method ?? 'GET',
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
    };
    requests.push(request);
    const route = routes[`${request.method} ${request.path}`];
    const answer = typeof route === 'function' ? route(request) : route;
    if (answer === undefined) return new Response(NOT_ROUTED, { status: 404 });
    return answer instanceof Response ? answer : Response.json(answer);
  });
  return { client: new CoreApiClient({ coreUrl: 'http://core.test', apiKey: 'key' }), requests };
}

/** Middleware that lets everything through. */
export function passThrough(): ToolMiddleware {
  return {
    rateLimiter: { check: () => ({ allowed: true }) },
    inputValidator: { validate: () => ({ valid: true, blocked: false, warnings: [] }) },
    auditLogger: {
      log: async () => undefined,
      wrap: (_tool: string, _args: unknown, fn: () => unknown) => fn(),
    },
    secretRedactor: { redact: (value: unknown) => value },
  } as unknown as ToolMiddleware;
}

export interface CalledTool {
  text: string;
  isError: boolean;
  /** The text parsed as JSON. */
  json: () => any;
}

export interface TestClient {
  client: Client;
  call: (name: string, args?: Record<string, unknown>) => Promise<CalledTool>;
}

/** An MCP client connected to a server that `register` has filled. */
export async function connect(
  register: (server: McpServer) => void | Promise<void>
): Promise<TestClient> {
  const server = new McpServer({ name: 'test', version: '1.0.0' });
  await register(server);
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  return {
    client,
    call: async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const [first] = result.content as { text?: string }[];
      const text = first?.text ?? '';
      return { text, isError: result.isError === true, json: () => JSON.parse(text) };
    },
  };
}
