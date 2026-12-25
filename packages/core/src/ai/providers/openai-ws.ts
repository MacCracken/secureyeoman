/**
 * OpenAI WebSocket Provider — Persistent-connection variant of the OpenAI provider.
 *
 * Uses the Responses API over WebSocket (`wss://api.openai.com/v1/responses`)
 * for ~40% faster multi-turn interactions. Key advantages:
 *   - Persistent connections avoid TCP+TLS handshake per request
 *   - A round of tool results goes on from the response that asked for them, via
 *     `previous_response_id`, instead of sending the whole conversation again
 *
 * Requests that come while the connection answers another one go over HTTP: the events
 * of a response do not say to which request they belong.
 *
 * Falls back to HTTP automatically when the WebSocket connection is unavailable
 * (circuit-breaker style: after 3 consecutive WS failures, disables WS for 60s).
 *
 * Implements the same AIProvider interface as OpenAIProvider — the AIClient
 * selects this variant when `modelConfig.useWebSocket` is true.
 */

import type {
  AIRequest,
  AIResponse,
  AIStreamChunk,
  AIMessage,
  AIProviderName,
} from '@secureyeoman/shared';
import { BaseProvider, type ProviderConfig } from './base.js';
import { OpenAIProvider } from './openai.js';
import { buildResponsesPayload, collectResponse, mapResponsesStream } from './openai-responses.js';
import {
  OpenAIWsTransport,
  type WsTransportConfig,
  type WsConnection,
} from '../transports/openai-ws-transport.js';
import { WsWarmup, type WsWarmupConfig } from '../ws-warmup.js';
import type { SecureLogger } from '../../logging/logger.js';

// ── Constants ────────────────────────────────────────────────────────────────

/** After this many consecutive WS failures, fall back to HTTP. */
const WS_FAILURE_THRESHOLD = 3;
/** How long to disable WS after hitting the failure threshold (ms). */
const WS_COOLDOWN_MS = 60_000;

// ── Provider ─────────────────────────────────────────────────────────────────

export class OpenAIWsProvider extends BaseProvider {
  readonly name: AIProviderName = 'openai';
  private readonly transport: OpenAIWsTransport;
  private readonly httpFallback: OpenAIProvider;
  private readonly wsWarmup: WsWarmup | null;
  private wsFailureCount = 0;
  private wsDisabledUntil = 0;
  private wsBusy = false;
  /** The tool calls of the last response on a connection: only their results go on from it. */
  private readonly openCalls = new WeakMap<WsConnection, Set<string>>();

  constructor(config: ProviderConfig, logger?: SecureLogger, warmupConfig?: WsWarmupConfig) {
    super(config, logger);

    const apiKey = config.apiKey ?? '';
    const wsConfig: WsTransportConfig = {
      apiKey,
      ...(config.model.baseUrl
        ? {
            endpoint: `${config.model.baseUrl.replace(/^http/, 'ws').replace(/\/+$/, '')}/responses`,
          }
        : {}),
    };

    this.transport = new OpenAIWsTransport(wsConfig, logger);
    this.httpFallback = new OpenAIProvider(config, logger);

    // Initialize warm-up if configured
    this.wsWarmup = warmupConfig?.enabled
      ? new WsWarmup({
          logger: logger?.child({ component: 'WsWarmup' }) ?? (null as unknown as SecureLogger),
          transport: this.transport,
          config: warmupConfig,
        })
      : null;
  }

  /** The Responses API has no stop sequences, so a request with some needs HTTP. */
  private canUseWs(request: AIRequest): boolean {
    if (this.wsBusy || request.stopSequences?.length) return false;
    return Date.now() >= this.wsDisabledUntil;
  }

  private recordWsSuccess(): void {
    this.wsFailureCount = 0;
  }

  private recordWsFailure(): void {
    this.wsFailureCount++;
    if (this.wsFailureCount >= WS_FAILURE_THRESHOLD) {
      this.wsFailureCount = 0;
      this.wsDisabledUntil = Date.now() + WS_COOLDOWN_MS;
      this.logger?.warn(
        { failures: WS_FAILURE_THRESHOLD, cooldownMs: WS_COOLDOWN_MS },
        'OpenAI WS disabled temporarily, falling back to HTTP'
      );
    }
  }

  // ── AIProvider interface ──────────────────────────────────────────────────

  protected async doChat(request: AIRequest): Promise<AIResponse> {
    if (!this.canUseWs(request)) {
      return this.httpFallback.chat(request);
    }

    try {
      const response = await collectResponse(this.streamWs(request), this.resolveModel(request));
      this.recordWsSuccess();
      return response;
    } catch (error) {
      this.recordWsFailure();
      this.logger?.debug(
        { error: error instanceof Error ? error.message : String(error) },
        'OpenAI WS chat failed, falling back to HTTP'
      );
      return this.httpFallback.chat(request);
    }
  }

  async *chatStream(request: AIRequest): AsyncGenerator<AIStreamChunk, void, unknown> {
    if (!this.canUseWs(request)) {
      yield* this.httpFallback.chatStream(request);
      return;
    }

    let answered = false;
    try {
      for await (const chunk of this.streamWs(request)) {
        answered = true;
        yield chunk;
      }
      this.recordWsSuccess();
    } catch (error) {
      this.recordWsFailure();
      // The reader has a part of the answer; another one from the start would follow on it
      if (answered) throw error;
      this.logger?.debug(
        { error: error instanceof Error ? error.message : String(error) },
        'OpenAI WS stream failed, falling back to HTTP'
      );
      yield* this.httpFallback.chatStream(request);
    }
  }

  // ── WebSocket chat implementation ─────────────────────────────────────────

  private async *streamWs(request: AIRequest): AsyncGenerator<AIStreamChunk, void, unknown> {
    this.wsBusy = true;
    let conn: WsConnection | undefined;
    let finished = false;
    try {
      conn = await this.transport.acquire();
      const model = this.resolveModel(request);
      const results = this.resultsForOpenCalls(request.messages, conn);
      const payload = {
        type: 'response.create',
        ...buildResponsesPayload(model, results ? { ...request, messages: results } : request, {
          maxTokens: this.resolveMaxTokens(request),
          temperature: this.resolveTemperature(request),
        }),
        ...(results ? { previous_response_id: conn.lastResponseId } : {}),
      };
      this.openCalls.delete(conn);

      for await (const chunk of mapResponsesStream(this.transport.send(conn, payload), model)) {
        if (chunk.type === 'done') {
          finished = true;
          if (chunk.stopReason === 'tool_use') {
            this.openCalls.set(conn, new Set(chunk.toolCalls?.map(({ id }) => id)));
          }
        }
        yield chunk;
      }
    } finally {
      if (conn && finished) this.transport.release(conn);
      else if (conn) this.transport.discard(conn);
      this.wsBusy = false;
    }
  }

  /**
   * What follows the last answer of the assistant, if that answer is the last response on
   * this connection. Every chat uses the same connection, so only the ids of the tool
   * calls tell; going on from another response would mix two conversations.
   */
  private resultsForOpenCalls(messages: AIMessage[], conn: WsConnection): AIMessage[] | null {
    const open = this.openCalls.get(conn);
    const last = messages.findIndex(
      ({ toolCalls }) => toolCalls?.length && toolCalls.every(({ id }) => open?.has(id))
    );
    return last === -1 ? null : messages.slice(last + 1);
  }

  // ── Warm-up ──────────────────────────────────────────────────────────────

  /**
   * Pre-acquire a WebSocket connection and send a minimal request to seed
   * the model state and `lastResponseId` chain.  Reduces first-response
   * latency for personality activations.
   *
   * No-op if warm-up is not configured.
   */
  async warmup(
    sessionKey: string,
    opts: {
      systemPrompt?: string;
      tools?: { name: string; description: string; parameters: Record<string, unknown> }[];
    } = {}
  ): Promise<boolean> {
    if (!this.wsWarmup) return false;
    const model = this.modelConfig.model ?? 'gpt-4o';
    return this.wsWarmup.warmup(sessionKey, { model, ...opts });
  }

  // ── Cleanup ───────────────────────────────────────────────────────────────

  /**
   * Get transport stats for monitoring.
   */
  getTransportStats(): ReturnType<OpenAIWsTransport['getPoolStats']> {
    return this.transport.getPoolStats();
  }

  /**
   * Dispose the transport (close all connections).
   */
  async dispose(): Promise<void> {
    await this.transport.dispose();
  }
}
