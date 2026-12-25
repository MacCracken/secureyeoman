/**
 * Runs a command of the CLI against a stand-in for the server, for tests.
 * With `servedBy` the answers come from the real route handlers of the gateway.
 */

import type { FastifyInstance, InjectOptions } from 'fastify';
import type { Command } from '../router.js';

export interface SentRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
}

/** A Response, or the JSON of a 200; undefined is a 404. */
export type Answer = (request: SentRequest) => unknown;

export interface CommandResult {
  code: number;
  out: string;
  err: string;
  requests: SentRequest[];
}

/** An answer with the error body of the gateway. */
export function gatewayError(statusCode: number, error: string, message: string): Response {
  return Response.json({ error, message, statusCode }, { status: statusCode });
}

/** Lets the routes that are registered in `app` answer. */
export function servedBy(app: FastifyInstance): Answer {
  return async ({ method, path, query, headers, body }) => {
    const search = new URLSearchParams(query).toString();
    const form = body instanceof FormData ? new Response(body) : undefined;
    const response = await app.inject({
      method: method as InjectOptions['method'],
      url: search ? `${path}?${search}` : path,
      headers: form ? { ...headers, 'content-type': form.headers.get('content-type')! } : headers,
      payload: form
        ? Buffer.from(await form.arrayBuffer())
        : (body as InjectOptions['payload'] | undefined),
    });
    const type = response.headers['content-type'];
    return new Response(response.statusCode === 204 ? null : response.payload, {
      status: response.statusCode,
      headers: type ? { 'content-type': type } : {},
    });
  };
}

export async function runCommand(
  command: Command,
  argv: string[],
  answer: Answer = () => undefined,
  /** Whether the output goes to a terminal. */
  isTTY = false
): Promise<CommandResult> {
  const result: CommandResult = { code: 0, out: '', err: '', requests: [] };
  const sink = (key: 'out' | 'err') =>
    ({
      isTTY,
      write(chunk: string) {
        result[key] += chunk;
        return true;
      },
    }) as unknown as NodeJS.WritableStream;

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const request: SentRequest = {
      method: init.method ?? 'GET',
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: { ...(init.headers as Record<string, string>) },
      body: typeof init.body === 'string' ? JSON.parse(init.body) : (init.body ?? undefined),
    };
    result.requests.push(request);
    const value = await answer(request);
    if (value instanceof Response) return value;
    if (value === undefined) return gatewayError(404, 'Not Found', 'Not found');
    return Response.json(value);
  };
  try {
    result.code = await command.run({ argv, stdout: sink('out'), stderr: sink('err') });
  } finally {
    globalThis.fetch = realFetch;
  }
  return result;
}
