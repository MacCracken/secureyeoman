/**
 * Tool utilities — shared helpers for wrapping tool handlers with middleware.
 */

import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z, type ZodType } from 'zod';
import type { McpToolManifest } from '@secureyeoman/shared';
import type { CoreApiClient } from '../core-client.js';
import type { ToolMiddleware } from './index.js';

/**
 * Global tool registry — populated by wrapToolHandler so the MCP server can
 * expose an internal callthrough endpoint without going through the full MCP
 * protocol (init → tools/call → close). Used by core's McpClientManager.callTool().
 */
export const globalToolRegistry = new Map<
  string,
  (args: Record<string, unknown>) => Promise<ToolResult>
>();

type ToolDefinition = Pick<RegisteredTool, 'description' | 'inputSchema'>;

/** The definitions of the tools in globalToolRegistry, as recordToolSchemas has seen them. */
const toolDefinitions = new Map<string, ToolDefinition>();

/** Clear the global tool registry. Call on server re-init to prevent stale entries. */
export function clearGlobalToolRegistry(): void {
  globalToolRegistry.clear();
  toolDefinitions.clear();
}

/** Keep the definition of every tool that is registered from now on: core calls and lists by it. */
export function recordToolSchemas(server: McpServer): void {
  for (const method of ['tool', 'registerTool'] as const) {
    const register = server[method].bind(server) as (...args: unknown[]) => RegisteredTool;
    server[method] = ((name: string, ...rest: unknown[]) => {
      const tool = register(name, ...rest);
      toolDefinitions.set(name, { description: tool.description, inputSchema: tool.inputSchema });
      return tool;
    }) as never;
  }
}

const inputSchemaOf = (tool: ToolDefinition | undefined): ZodType =>
  (tool?.inputSchema as ZodType | undefined) ?? z.object({});

/** The registered tools, described as the MCP protocol does in its answer to tools/list. */
export function describeRegisteredTools(): McpToolManifest[] {
  return [...toolDefinitions].map(([name, tool]) => ({
    name,
    description: tool.description ?? '',
    inputSchema: z.toJSONSchema(inputSchemaOf(tool), { target: 'draft-7', io: 'input' }),
  }));
}

/**
 * Call a tool without the MCP protocol. The SDK checks the arguments of the
 * calls it receives and fills in defaults; the handlers rely on both.
 * Returns undefined when there is no such tool.
 */
export async function callRegisteredTool(
  name: string,
  args: unknown
): Promise<ToolResult | undefined> {
  const handler = globalToolRegistry.get(name);
  if (!handler) return undefined;
  const parsed = await inputSchemaOf(toolDefinitions.get(name)).safeParseAsync(args ?? {});
  if (!parsed.success) {
    return errorResponse(`Invalid arguments for tool "${name}": ${z.prettifyError(parsed.error)}`);
  }
  return handler(parsed.data as Record<string, unknown>);
}

/**
 * Binary data goes in image or resource content, never as base64 in a text:
 * text is searched for secrets and may be altered.
 */
export type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource'; resource: { uri: string; mimeType: string; blob: string } };

export interface ToolResult {
  [key: string]: unknown;
  content: ToolContent[];
  isError?: boolean;
}

export function wrapToolHandler<T extends Record<string, unknown>>(
  toolName: string,
  middleware: ToolMiddleware,
  handler: (args: T) => Promise<ToolResult>
): (args: T) => Promise<ToolResult> {
  const wrapped = async (args: T): Promise<ToolResult> => {
    // 1. Rate limit check
    const rateResult = middleware.rateLimiter.check(toolName);
    if (!rateResult.allowed) {
      return {
        content: [
          {
            type: 'text',
            text: `Rate limit exceeded for "${toolName}". Retry after ${rateResult.retryAfterMs}ms.`,
          },
        ],
        isError: true,
      };
    }

    // 2. Input validation
    const validation = middleware.inputValidator.validate(args);
    if (validation.blocked) {
      return {
        content: [
          {
            type: 'text',
            text: `Input blocked: ${validation.blockReason ?? 'Injection detected'}`,
          },
        ],
        isError: true,
      };
    }

    // 3. Execute with audit logging
    try {
      const result = await middleware.auditLogger.wrap(toolName, args, async () => {
        return handler(args);
      });

      // 4. Redact secrets from output
      const redacted = middleware.secretRedactor.redact(result) as ToolResult;
      return redacted;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // An error can quote the output of a program or the answer of a service.
      return middleware.secretRedactor.redact(
        errorResponse(`Tool "${toolName}" failed: ${message}`)
      ) as ToolResult;
    }
  };

  // Register in the global callthrough registry so the internal tool-call
  // endpoint can invoke handlers without going through the MCP protocol.
  globalToolRegistry.set(
    toolName,
    wrapped as (args: Record<string, unknown>) => Promise<ToolResult>
  );

  return wrapped;
}

// ── Shared Response Helpers ──────────────────────────────────────────────────

/** Wrap any data as a JSON-formatted MCP tool result; a text (a diff, a log) stays as it is. */
export function jsonResponse(data: unknown): ToolResult {
  return textResponse(typeof data === 'string' ? data : JSON.stringify(data, null, 2));
}

/** The answer to a write: some services confirm it without a body. */
export function writeResponse(data: unknown): ToolResult {
  return jsonResponse(data ?? { success: true });
}

/** Return a labelled text block (e.g. "Agent Details\n---\n{...}"). */
export function labelledResponse(label: string, body: unknown): ToolResult {
  const text = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
  return { content: [{ type: 'text' as const, text: `${label}\n---\n${text}` }] };
}

/** Return a plain text MCP tool result. */
export function textResponse(text: string): ToolResult {
  return { content: [{ type: 'text' as const, text }] };
}

/** Return an error MCP tool result. */
export function errorResponse(message: string): ToolResult {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

/**
 * Check an HttpResult and return an error ToolResult if the request failed,
 * or null if it succeeded.  Eliminates the repeated
 *   `if (!ok) return errorResponse(\`… failed: HTTP ${status}\n${JSON.stringify(body)}\`)`
 * boilerplate across tool files.
 */
export function checkHttpOk(result: HttpResult, context: string): ToolResult | null {
  if (result.ok) return null;
  return errorResponse(`${context}: HTTP ${result.status}\n${JSON.stringify(result.body)}`);
}

// ── Query Builder ───────────────────────────────────────────────────────────

/**
 * Build a query string object from tool args, including only defined/non-null values.
 * Numbers are converted to strings automatically.
 */
export function buildQueryFromArgs(
  args: Record<string, unknown>,
  keys: string[]
): Record<string, string> {
  const q: Record<string, string> = {};
  for (const key of keys) {
    const val = args[key];
    if (val !== undefined && val !== null) {
      q[key] = typeof val === 'string' ? val : String(val);
    }
  }
  return q;
}

// ── Disabled Tool Stub ──────────────────────────────────────────────────────

/**
 * Register a single disabled-status stub tool. Used when a feature flag is off.
 * Replaces the boilerplate each tool file repeats for the disabled case.
 */
export function registerDisabledStub(
  server: McpServer,
  middleware: ToolMiddleware,
  toolName: string,
  message: string
): void {
  server.registerTool(
    toolName,
    { description: `(disabled) ${message}`, inputSchema: {} },
    wrapToolHandler(toolName, middleware, async () => errorResponse(message))
  );
}

// ── Generic HTTP Client ─────────────────────────────────────────────────────

export interface HttpResult {
  ok: boolean;
  status: number;
  body: unknown;
}

/** Parse a fetch Response body, preferring JSON, falling back to text. */
export async function parseResponseBody(res: Response): Promise<unknown> {
  // A body can be read only once, so take it as text first.
  const text = await res.text().catch(() => '');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * One segment of a request path. A tool argument must not reach another path
 * than the one meant: encoding covers `/`, `?` and `#`, but not the names that
 * URL parsing resolves.
 */
export function pathSegment(value: unknown): string {
  const segment = typeof value === 'number' ? String(value) : value;
  if (typeof segment !== 'string' || ['', '.', '..'].includes(segment)) {
    throw new Error(`Not a valid name or id: "${segment}"`);
  }
  return encodeURIComponent(segment);
}

/** A `..` that comes from a tool argument; URL parsing would resolve it to another route. */
const DOT_SEGMENT = /\/(\.|%2e){1,2}(?=[/?#]|$)/i;

const READ_TIMEOUT_MS = 30_000;
/** Longer than the minute for which core and the MCP SDK's client wait for a tool. */
const WRITE_TIMEOUT_MS = 120_000;

/**
 * Minimal HTTP client factory for tool files that call external REST APIs.
 * Eliminates the repeated get/post/put/delete helpers in agnos-tools,
 * agnostic-tools, trading-tools, etc.
 *
 * Every request has a time limit; pass `timeoutMs` for work that may take longer.
 */
export function createHttpClient(baseUrl: string, defaultHeaders: Record<string, string> = {}) {
  const base = baseUrl.replace(/\/$/, '');
  const headers = { 'Content-Type': 'application/json', ...defaultHeaders };

  async function request(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = method === 'GET' ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS
  ): Promise<HttpResult> {
    if (DOT_SEGMENT.test(path.split('?')[0]!)) throw new Error(`Not a valid path: ${path}`);
    const signal = AbortSignal.timeout(timeoutMs);
    const opts: RequestInit = { method, headers, signal };
    if (body !== undefined) opts.body = JSON.stringify(body);
    try {
      const res = await fetch(`${base}${path}`, opts);
      const parsed = await parseResponseBody(res);
      // A body that breaks off is parsed as an empty one.
      signal.throwIfAborted();
      return { ok: res.ok, status: res.status, body: parsed };
    } catch (err) {
      if (signal.aborted) {
        throw new Error(`No answer from ${base} within ${timeoutMs / 1000} s`, { cause: err });
      }
      throw err;
    }
  }

  return {
    get: (path: string) => request('GET', path),
    post: (path: string, body?: unknown, timeoutMs?: number) =>
      request('POST', path, body, timeoutMs),
    put: (path: string, body?: unknown) => request('PUT', path, body),
    delete: (path: string) => request('DELETE', path),
    patch: (path: string, body?: unknown) => request('PATCH', path, body),
  };
}

// ── API Proxy Tool Factory ────────────────────────────────────────────────────

/**
 * Definition for a simple API-proxy tool: GET/POST/PUT/DELETE → JSON response.
 *
 * Covers the most common pattern across tool files:
 *   server.registerTool(name, { description, inputSchema },
 *     wrapToolHandler(name, middleware, async (args) => {
 *       const result = await client.get(path, query);
 *       return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
 *     })
 *   );
 */
export interface ApiProxyToolDef<T extends Record<string, unknown> = Record<string, unknown>> {
  name: string;
  description: string;
  inputSchema: Record<string, ZodType>;
  method?: 'get' | 'post' | 'put' | 'delete';
  /** Build the request path (may embed args for path params). */
  buildPath: (args: T) => string;
  /** Build query string params for GET and DELETE requests. */
  buildQuery?: (args: T) => Record<string, string>;
  /** Build the request body for POST/PUT requests. */
  buildBody?: (args: T) => unknown;
}

/** What a proxy tool needs from its client: the core client, or an adapter for another REST API. */
export type ApiProxyClient = Pick<CoreApiClient, 'get' | 'post' | 'put' | 'delete'>;

/**
 * Register a single API-proxy MCP tool.
 *
 * Handles the registerTool + wrapToolHandler boilerplate so callers only
 * need to describe what the tool does and how to map args to an API call.
 */
export function registerApiProxyTool<T extends Record<string, unknown>>(
  server: McpServer,
  client: ApiProxyClient,
  middleware: ToolMiddleware,
  def: ApiProxyToolDef<T>
): void {
  const { name, description, inputSchema, method = 'get', buildPath, buildQuery, buildBody } = def;

  server.registerTool(
    name,
    { description, inputSchema },

    wrapToolHandler(name, middleware, async (args: any) => {
      const typedArgs = args as T;
      const path = buildPath(typedArgs);
      const query = buildQuery?.(typedArgs);
      const body = buildBody ? buildBody(typedArgs) : typedArgs;

      if (method === 'get') return jsonResponse(await client.get(path, query));
      if (method === 'post') return writeResponse(await client.post(path, body));
      if (method === 'put') return writeResponse(await client.put(path, body));
      return writeResponse(await client.delete(path, query));
    })
  );
}
