/**
 * Extracts a readable message from an unknown error value.
 * Use in route catch blocks: `reply.code(400).send({ error: toErrorMessage(err) })`
 */
export function toErrorMessage(err: unknown): string {
  return err instanceof Error ? errorToString(err) : 'Unknown error';
}

/**
 * Like {@link toErrorMessage} but stringifies non-Error values instead of
 * returning a generic fallback.  Prefer this when the caller needs the raw
 * error value for logging or debugging.
 */
export function errorToString(err: unknown): string {
  // A refused connection to a name with several addresses, as localhost has, comes
  // without a message of its own.
  if (err instanceof AggregateError && !err.message) {
    return err.errors.map(errorToString).join('; ');
  }
  return err instanceof Error ? err.message : String(err);
}

import type { FastifyReply } from 'fastify';
import type { ApiErrorResponse } from '@secureyeoman/shared';

const HTTP_STATUS_NAMES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  402: 'Payment Required',
  409: 'Conflict',
  410: 'Gone',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
};

export function httpStatusName(code: number): string {
  return HTTP_STATUS_NAMES[code] ?? 'Error';
}

export function sendError(
  reply: FastifyReply,
  statusCode: number,
  message: string,
  opts?: { headers?: Record<string, string>; extra?: Record<string, unknown> }
): FastifyReply {
  // For 500 Internal Server Error, sanitize the message to avoid leaking internals.
  // Other 5xx codes (502, 503) use intentional status descriptions and are safe to surface.
  const safeMessage = statusCode === 500 ? 'An internal error occurred' : message;
  if (opts?.headers) {
    for (const [k, v] of Object.entries(opts.headers)) {
      reply.header(k, v);
    }
  }
  const body: ApiErrorResponse & Record<string, unknown> = {
    error: httpStatusName(statusCode),
    message: safeMessage,
    statusCode,
    ...opts?.extra,
  };
  return reply.code(statusCode).send(body);
}
