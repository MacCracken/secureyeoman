/**
 * CoreApiClient — typed HTTP client wrapping fetch() to call core REST API.
 *
 * Authenticates via x-api-key header with the key core and this service share.
 *
 * When the coreUrl is HTTPS and NODE_ENV=development (or NODE_TLS_REJECT_UNAUTHORIZED=0),
 * a custom undici Agent with rejectUnauthorized=false is used so MCP can reach the core
 * gateway even when the TLS cert is issued for a public hostname (e.g. dev.example.com)
 * rather than the Docker service name ('core').  In production, full TLS verification
 * is always enforced.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { ACTING_PERSONALITY_HEADER } from '@secureyeoman/shared';
import { Agent } from 'undici';

/**
 * The personality that core runs the current tool for, as core signed it; '' if core named
 * none, and undefined if it was not core that called. It goes back to core with every
 * request of the tool, so that core knows whose rights apply.
 */
export const actingPersonality = new AsyncLocalStorage<string>();

export interface CoreApiClientOptions {
  coreUrl: string;
  /** Key for x-api-key auth (MCP_CORE_API_KEY). */
  apiKey: string;
}

export class CoreApiClient {
  private readonly baseUrl: string;
  /** The path of the base URL, for a core behind a prefix. */
  private readonly basePath: string;
  private readonly apiKey: string;
  /** Undici agent used only for internal MCP→core requests. */
  private readonly dispatcher: any;

  constructor(opts: CoreApiClientOptions) {
    this.baseUrl = opts.coreUrl.replace(/\/+$/, '');
    this.basePath = new URL(this.baseUrl).pathname.replace(/\/+$/, '');
    this.apiKey = opts.apiKey;

    // Only disable TLS verification in development environments.
    // In production, full certificate verification is always enforced.
    const skipTlsVerify =
      process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || process.env.NODE_ENV === 'development';
    this.dispatcher = new Agent({
      connect: { rejectUnauthorized: !skipTlsVerify },
      // undici gives up after 5 minutes without headers; each request has its own limit.
      headersTimeout: 0,
      bodyTimeout: 0,
    });
  }

  async get<T = unknown>(path: string, query?: Record<string, string>): Promise<T> {
    return this.request<T>('GET', path, { query });
  }

  /** `body` is sent as JSON, or as a form when it is a FormData. */
  async post<T = unknown>(
    path: string,
    body?: unknown,
    options?: { timeoutMs?: number }
  ): Promise<T> {
    return this.request<T>('POST', path, { body, ...options });
  }

  async put<T = unknown>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('PUT', path, { body });
  }

  async delete<T = unknown>(path: string, query?: Record<string, string>): Promise<T> {
    return this.request<T>('DELETE', path, { query });
  }

  async healthCheck(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(5000),
        dispatcher: this.dispatcher,
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * The URL of a core route. Tools build paths from arguments that a model
   * chose, so a path that URL parsing would change is refused: `..` segments,
   * `?`, `#`, and everything else that encodeURIComponent would have escaped.
   * The key of this service must not reach another route than the one meant.
   */
  private buildUrl(path: string, query?: Record<string, string>): string {
    const url = new URL(`${this.baseUrl}${path}`);
    if (url.pathname !== `${this.basePath}${path}`) {
      throw new Error(`Not a valid path for the core API: ${path}`);
    }
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== '') url.searchParams.set(k, v);
      }
    }
    return url.toString();
  }

  private async request<T>(
    method: string,
    path: string,
    { query, body, timeoutMs = 15_000 }: RequestOptions
  ): Promise<T> {
    const isForm = body instanceof FormData;
    const acting = actingPersonality.getStore();
    const res = await fetch(this.buildUrl(path, query), {
      method,
      headers: {
        'x-api-key': this.apiKey,
        ...(acting && { [ACTING_PERSONALITY_HEADER]: acting }),
        // Announcing JSON without sending any is refused by both cores; fetch
        // itself announces a form.
        ...(body !== undefined && !isForm && { 'Content-Type': 'application/json' }),
      },
      body: body === undefined || isForm ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      dispatcher: this.dispatcher,
    });
    const text = await res.text();
    if (!res.ok) throw new CoreApiError(res.status, text, `${method} ${path}`);
    // 204, and some answers to writes, have no body.
    if (text === '') return null as T;
    const isJson = res.headers.get('content-type')?.includes('json');
    return (isJson ? JSON.parse(text) : text) as T;
  }
}

interface RequestOptions {
  query?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
}

export class CoreApiError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly body: string,
    /** The method and path that were called. */
    call: string
  ) {
    super(describeFailure(statusCode, body, call));
    this.name = 'CoreApiError';
  }
}

/** The answer to a path that is not routed, as opposed to "Task not found". */
const NOT_ROUTED = /^(not found|route \S+ not found)$/i;

/**
 * What an error answer means. sy-core and the TypeScript gateway do not serve
 * the same routes, so "not here" must not read as "no such item".
 */
function describeFailure(statusCode: number, body: string, call: string): string {
  let reason = body.trim();
  let missingPermission = '';
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    // sy-core gives the reason as `error`, the gateway as `message`.
    reason = String(parsed.message ?? parsed.error ?? reason);
    if (statusCode === 403 && parsed.resource) {
      missingPermission = ` (${String(parsed.resource)}:${String(parsed.action)})`;
    }
  } catch {
    // not JSON
  }
  const isGeneric = reason === '' || NOT_ROUTED.test(reason);
  if (statusCode === 405 || statusCode === 501 || (statusCode === 404 && isGeneric)) {
    return `This core does not offer this function (${call})${isGeneric ? '' : `: ${reason}`}`;
  }
  return `Core API error ${statusCode}: ${reason}${missingPermission}`;
}
