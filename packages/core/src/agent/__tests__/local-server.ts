/** A stand-in for a parent instance or an AI provider, for tests: listens on a free local port. */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buffer } from 'node:stream/consumers';

export interface ReceivedRequest {
  /** Method and path, such as `GET /health` */
  route: string;
  query: URLSearchParams;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

/** Returns a Response, or the JSON of a 200; undefined is a 404. */
export type Answer = (request: ReceivedRequest) => unknown;

export interface LocalServer {
  url: string;
  requests: ReceivedRequest[];
  close: () => Promise<void>;
}

export async function localServer(answer: Answer): Promise<LocalServer> {
  const requests: ReceivedRequest[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const { pathname, searchParams } = new URL(req.url!, 'http://localhost');
      const text = (await buffer(req)).toString();
      const request: ReceivedRequest = {
        route: `${req.method} ${pathname}`,
        query: searchParams,
        headers: req.headers,
        body: text ? JSON.parse(text) : undefined,
      };
      requests.push(request);
      const body = await answer(request);
      const response =
        body instanceof Response
          ? body
          : Response.json(body ?? { error: 'Not Found' }, { status: body ? 200 : 404 });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    })();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** The two servers that can be a parent, as far as an agent asks them who a token belongs to. */
export type ParentKind = 'gateway' | 'sy-core';

const USERS: Record<string, { userId: string; role: string; permissions: string[] }> = {
  sck_operator: { userId: 'o', role: 'operator', permissions: [] },
  sck_scoped: { userId: 's', role: 'operator', permissions: ['brain:read'] },
  sck_viewer: { userId: 'v', role: 'viewer', permissions: ['chat:read', 'brain:read'] },
  'a.jwt': { userId: 'admin', role: 'admin', permissions: ['*:*'] },
};

const refusal = (status: number): Response => Response.json({ error: 'no' }, { status });

/** Answers the auth routes like that server does, and leaves the rest to `answer`. */
export function parentAuth(kind: ParentKind, answer: Answer = () => undefined): Answer {
  return (request) => {
    // An API key counts in its own header only.
    const { authorization, 'x-api-key': apiKey } = request.headers;
    const bearer = String(authorization ?? '').replace(/^Bearer /, '');
    const caller = apiKey
      ? USERS[String(apiKey)]
      : bearer.startsWith('sck_')
        ? null
        : USERS[bearer];
    if (!caller) return refusal(401);

    if (kind === 'sy-core' && request.route === 'GET /api/v1/auth/me') return caller;
    if (request.route === 'POST /api/v1/auth/verify') {
      if (!['admin', kind === 'gateway' ? 'operator' : 'service'].includes(caller.role)) {
        return refusal(403);
      }
      const user = USERS[request.body.token];
      return user ? { valid: true, ...user } : { valid: false };
    }
    if (request.route.includes('/api/v1/auth/'))
      return refusal(caller.role === 'viewer' ? 403 : 404);
    return answer(request);
  };
}
