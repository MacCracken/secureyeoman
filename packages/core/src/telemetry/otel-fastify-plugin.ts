/**
 * Fastify OTEL Plugin (Phase 83)
 *
 * Wraps each incoming HTTP request in an OpenTelemetry span.
 * Safe when the OTel SDK is not initialized — getTracer() returns a
 * no-op tracer, so span operations are zero-overhead no-ops.
 *
 * Also injects X-Trace-Id response header so callers can correlate
 * requests to traces without querying the collector directly.
 */

import type { FastifyInstance } from 'fastify';
import { getTracer } from './otel.js';
import { SpanStatusCode, SpanKind, isValidTraceId } from '@opentelemetry/api';

export async function otelFastifyPlugin(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', async (request, reply) => {
    const tracer = getTracer('http');
    const spanName = `${request.method} ${request.routeOptions?.url ?? request.url.split('?')[0]}`;

    const span = tracer.startSpan(spanName, {
      kind: SpanKind.SERVER,
      attributes: {
        'http.method': request.method,
        // Without the query, which can hold a token or the code of a login
        'http.target': request.url.split('?')[0],
        'http.route': request.routeOptions?.url ?? request.url.split('?')[0],
        'http.host': request.hostname,
      },
    });

    // Store span reference for cleanup in onResponse / onError hooks
    (request as any)._otelSpan = span;

    // Here, because the headers are gone by the time of onResponse
    const { traceId } = span.spanContext();
    if (isValidTraceId(traceId)) void reply.header('X-Trace-Id', traceId);
  });

  app.addHook('onResponse', async (request, reply) => {
    const span = (request as any)._otelSpan;
    if (!span) return;

    span.setAttribute('http.status_code', reply.statusCode);
    if (reply.statusCode >= 500) {
      span.setStatus({ code: SpanStatusCode.ERROR });
    } else {
      span.setStatus({ code: SpanStatusCode.OK });
    }

    span.end();
  });

  app.addHook('onError', async (request, _reply, error) => {
    const span = (request as any)._otelSpan;
    if (!span) return;

    span.recordException(error);
    span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
  });
}

// Fastify keeps the hooks of a plugin to the routes inside it, unless the plugin says otherwise.
Object.assign(otelFastifyPlugin, { [Symbol.for('skip-override')]: true });
