import { vi } from 'vitest';

/** A request the code under test sent to the core. `path` is without /api/v1 and the query. */
export interface ServerCall {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

class Reply {
  constructor(
    readonly status: number,
    readonly body?: unknown
  ) {}
}

/** An answer with another status than 200. */
export function reply(status: number, body?: unknown): Reply {
  return new Reply(status, body);
}

/** How the core answers a route it has not implemented. */
export function notImplemented(message: string): Reply {
  return new Reply(501, { error: 'Not implemented', message });
}

/**
 * Replace fetch() by a core that knows only `routes`, so that a test
 * runs the real API client and sees the requests it sends. Everything else is a 404, as in the
 * core. A route is "GET /tasks" and its answer, or a function that gets the call and returns it.
 * Undo with vi.unstubAllGlobals().
 */
export function mockServer(routes: Record<string, unknown>) {
  const calls: ServerCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const url = new URL(input, 'http://core');
      const call: ServerCall = {
        method: init.method ?? 'GET',
        path: url.pathname.replace(/^\/api\/v1/, ''),
        query: url.searchParams,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
      };
      calls.push(call);
      const answer = routes[`${call.method} ${call.path}`];
      const result = typeof answer === 'function' ? ((await answer(call)) as unknown) : answer;
      const { status, body } =
        result instanceof Reply
          ? result
          : result === undefined
            ? new Reply(404, { error: 'Not Found' })
            : new Reply(200, result);
      return new Response(body === undefined ? null : JSON.stringify(body), { status });
    })
  );
  return {
    calls,
    routes,
    /** The requests sent to one route, "POST /tasks". */
    to: (route: string) => calls.filter((c) => `${c.method} ${c.path}` === route),
  };
}
