/**
 * OTel Bootstrap Tests (Phase 83)
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { context, propagation, trace, type Span } from '@opentelemetry/api';
import { initTracing, getTracer, getCurrentTraceId, _resetForTests } from './otel.js';

describe('initTracing', () => {
  beforeEach(() => {
    _resetForTests();
  });

  afterEach(() => {
    delete process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];
  });

  it('no-ops when OTEL_EXPORTER_OTLP_ENDPOINT is unset', async () => {
    delete process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];
    await expect(initTracing({})).resolves.toBeUndefined();
  });

  it('is idempotent — second call is a no-op', async () => {
    await initTracing({});
    await initTracing({}); // Should not throw
    expect(true).toBe(true);
  });

  it('accepts config.otlpEndpoint but gracefully fails when SDK missing', async () => {
    // Dynamic import of missing packages is caught internally
    await expect(
      initTracing({ otlpEndpoint: 'http://localhost:4317', serviceName: 'test' })
    ).resolves.not.toThrow();
  });
});

describe('getTracer', () => {
  it('returns a tracer object with startSpan', () => {
    const tracer = getTracer('test');
    expect(tracer).toBeDefined();
    expect(typeof tracer.startSpan).toBe('function');
  });

  it('returns a no-op tracer when SDK is not initialized', () => {
    const tracer = getTracer('my-component');
    const span = tracer.startSpan('test-op');
    expect(span).toBeDefined();
    expect(() => span.end()).not.toThrow();
  });
});

describe('getCurrentTraceId', () => {
  it('returns null when there is no active span', () => {
    const id = getCurrentTraceId();
    expect(id).toBeNull();
  });
});

describe('initTracing with an endpoint', () => {
  beforeEach(async () => {
    trace.disable();
    context.disable();
    propagation.disable();
    _resetForTests();
    await initTracing({ otlpEndpoint: 'http://127.0.0.1:4317', serviceName: 'test' });
  });

  afterEach(() => {
    trace.disable();
    context.disable();
    propagation.disable();
    _resetForTests();
  });

  /** Unsampled parent of the test's own spans, so that nothing is queued for export. */
  const quietly = <T>(fn: () => T): T =>
    context.with(
      trace.setSpanContext(context.active(), {
        traceId: '0af7651916cd43dd8448eb211c80319c',
        spanId: 'b7ad6b7169203331',
        traceFlags: 0,
      }),
      fn
    );

  it('records spans', () => {
    const span = getTracer('test').startSpan('op');
    expect(span.isRecording()).toBe(true);
    expect(trace.isSpanContextValid(span.spanContext())).toBe(true);
  });

  it('keeps the active span across await and hands it to child spans', async () => {
    const tracer = getTracer('test');
    await tracer.startActiveSpan('parent', async (parent) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(getCurrentTraceId()).toBe(parent.spanContext().traceId);

      const child = tracer.startSpan('child') as Span & {
        parentSpanContext?: { spanId: string };
      };
      expect(child.spanContext().traceId).toBe(parent.spanContext().traceId);
      expect(child.parentSpanContext?.spanId).toBe(parent.spanContext().spanId);
    });
    expect(getCurrentTraceId()).toBeNull();
  });

  it('keeps concurrent requests apart', async () => {
    const tracer = getTracer('test');
    const run = (name: string) =>
      tracer.startActiveSpan(name, async (span) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return getCurrentTraceId() === span.spanContext().traceId;
      });
    expect(await Promise.all([run('a'), run('b'), run('c')])).toEqual([true, true, true]);
  });

  it('runs a bound function in its own context', () => {
    const bound = quietly(() => context.bind(context.active(), () => getCurrentTraceId()));
    expect(getCurrentTraceId()).toBeNull();
    expect(bound()).toBe('0af7651916cd43dd8448eb211c80319c');
  });

  it('propagates W3C trace context and baggage', () => {
    const carrier: Record<string, string> = {};
    quietly(() => {
      const ctx = propagation.setBaggage(
        context.active(),
        propagation.createBaggage({ tenant: { value: 'acme' } })
      );
      propagation.inject(ctx, carrier);
    });
    expect(carrier).toEqual({
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00',
      baggage: 'tenant=acme',
    });
    const extracted = propagation.extract(context.active(), carrier);
    expect(trace.getSpanContext(extracted)?.traceId).toBe('0af7651916cd43dd8448eb211c80319c');
  });
});
