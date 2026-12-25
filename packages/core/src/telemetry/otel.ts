/**
 * OpenTelemetry Bootstrap (Phase 83)
 *
 * Provides:
 *   initTracing()       — call once at startup; no-op when env var absent
 *   getTracer(name)     — returns a tracer (no-op tracer when SDK not inited)
 *   getCurrentTraceId() — extracts active span's traceId for log correlation
 *
 * Design:
 *   @opentelemetry/api is always installed (lightweight, peer-dep friendly).
 *   The heavier sdk-trace + exporter are dynamic-imported only when
 *   OTEL_EXPORTER_OTLP_ENDPOINT is present, so binary builds that don't
 *   need tracing incur zero overhead.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  context,
  propagation,
  ROOT_CONTEXT,
  trace,
  type Context,
  type ContextManager,
  type Tracer,
} from '@opentelemetry/api';

export interface TelemetryConfig {
  /** OTLP gRPC endpoint, e.g. "http://otel-collector:4317" */
  otlpEndpoint?: string;
  /** Service name sent to the collector. Defaults to "secureyeoman". */
  serviceName?: string;
  /** Head-based sampling rate (0.0–1.0). Defaults to 1.0 (sample everything). */
  samplingRate?: number;
}

let _initialized = false;

/**
 * Carries the active span across async calls, so that child spans find their
 * parent and log lines find their trace id. SDK 3 no longer registers one with
 * the tracer provider.
 */
class AsyncContextManager implements ContextManager {
  private readonly storage = new AsyncLocalStorage<Context>();

  active(): Context {
    return this.storage.getStore() ?? ROOT_CONTEXT;
  }

  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    ctx: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    return this.storage.run(ctx, () => fn.call(thisArg, ...args));
  }

  bind<T>(ctx: Context, target: T): T {
    if (typeof target !== 'function') return target;
    const { storage } = this;
    return new Proxy(target, {
      apply: (fn, thisArg, args): unknown =>
        storage.run(ctx, () => Reflect.apply(fn, thisArg, args)),
    });
  }

  enable(): this {
    return this;
  }

  disable(): this {
    this.storage.disable();
    return this;
  }
}

/** Positive number from the environment, or undefined when unset or not a number. */
function envNumber(name: string): number | undefined {
  const value = Number(process.env[name]?.trim() || NaN);
  return Number.isNaN(value) ? undefined : value;
}

/**
 * Bootstrap OpenTelemetry tracing.
 *
 * If `OTEL_EXPORTER_OTLP_ENDPOINT` is set (or `config.otlpEndpoint`),
 * dynamically imports the Node.js SDK and OTLP gRPC exporter and registers
 * the global TracerProvider. Safe to call multiple times (idempotent).
 */
export async function initTracing(config: TelemetryConfig = {}): Promise<void> {
  if (_initialized) return;

  const endpoint = config.otlpEndpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) {
    // No endpoint configured — leave the global no-op API in place
    _initialized = true;
    return;
  }

  try {
    const [
      sdkTrace,
      { OTLPTraceExporter },
      { resourceFromAttributes },
      { CompositePropagator, W3CTraceContextPropagator, W3CBaggagePropagator },
    ] = await Promise.all([
      import('@opentelemetry/sdk-trace'),
      import('@opentelemetry/exporter-trace-otlp-grpc'),
      import('@opentelemetry/resources'),
      import('@opentelemetry/core'),
    ]);

    const serviceName = config.serviceName ?? process.env.OTEL_SERVICE_NAME ?? 'secureyeoman';
    const samplingRate = config.samplingRate ?? 1.0;

    const sampler =
      samplingRate < 1.0
        ? new sdkTrace.TraceIdRatioBasedSampler(samplingRate)
        : new sdkTrace.AlwaysOnSampler();

    const resource = resourceFromAttributes({ 'service.name': serviceName });
    const exporter = new OTLPTraceExporter({ url: endpoint });
    const provider = new sdkTrace.TracerProvider({
      resource,
      sampler,
      // SDK 3 reads no OTEL_* variables itself.
      spanLimits: {
        attributeValueLengthLimit:
          envNumber('OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT') ??
          envNumber('OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT'),
        attributeCountLimit:
          envNumber('OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT') ?? envNumber('OTEL_ATTRIBUTE_COUNT_LIMIT'),
        linkCountLimit: envNumber('OTEL_SPAN_LINK_COUNT_LIMIT'),
        eventCountLimit: envNumber('OTEL_SPAN_EVENT_COUNT_LIMIT'),
        attributePerEventCountLimit: envNumber('OTEL_SPAN_ATTRIBUTE_PER_EVENT_COUNT_LIMIT'),
        attributePerLinkCountLimit: envNumber('OTEL_SPAN_ATTRIBUTE_PER_LINK_COUNT_LIMIT'),
      },
      spanProcessors: [
        new sdkTrace.BatchSpanProcessor({
          exporter,
          maxExportBatchSize: envNumber('OTEL_BSP_MAX_EXPORT_BATCH_SIZE'),
          maxQueueSize: envNumber('OTEL_BSP_MAX_QUEUE_SIZE'),
          scheduledDelayMillis: envNumber('OTEL_BSP_SCHEDULE_DELAY'),
          exportTimeoutMillis: envNumber('OTEL_BSP_EXPORT_TIMEOUT'),
        }),
      ],
    });
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncContextManager());
    propagation.setGlobalPropagator(
      new CompositePropagator({
        propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
      })
    );

    _initialized = true;
  } catch (err) {
    // Non-fatal — tracing degrades gracefully to no-op
    process.stderr.write(
      `[otel] Failed to initialize tracing: ${err instanceof Error ? err.message : String(err)}\n`
    );
    _initialized = true;
  }
}

/**
 * Get a named tracer. Returns the global API tracer which is a no-op when
 * the SDK has not been initialized, so callers never need to guard.
 */
export function getTracer(name: string): Tracer {
  return trace.getTracer(name);
}

/**
 * Extract the current span's traceId for log correlation.
 * Returns null when no active span exists (most of the time in no-op mode).
 */
export function getCurrentTraceId(): string | null {
  return trace.getActiveSpan()?.spanContext().traceId ?? null;
}

/** Reset internal state — test helper only */
export function _resetForTests(): void {
  _initialized = false;
}
