/**
 * AGNOS Gateway Provider
 *
 * Routes LLM calls through the AGNOS LLM gateway, which provides:
 * - Multi-provider routing (Ollama, llama.cpp, OpenAI, Anthropic)
 * - Token accounting per agent
 * - Response caching and rate limiting
 * - Local-first with cloud fallback
 *
 * Uses OpenAI-compatible /v1/chat/completions endpoint.
 */

import type { AIRequest, AIResponse, AIStreamChunk, AIProviderName } from '@secureyeoman/shared';
import { BaseProvider, type ProviderConfig } from './base.js';
import { ProviderUnavailableError, InvalidResponseError } from '../errors.js';
import type { SecureLogger } from '../../logging/logger.js';
import type { AgnosClient } from '../../integrations/agnos/agnos-client.js';
import {
  type OAIChatResponse,
  mapMessagesToOAI,
  mapToolsToOAI,
  mapOAIResponse,
  mapOAIStream,
  buildOAIRequestBody,
  parseOAISSEStream,
} from './oai-compat.js';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8088';

export interface AGNOSProviderTokenBudgetConfig {
  /** AgnosClient for token budget calls. */
  agnosClient?: AgnosClient;
  /** Project identifier for token accounting. */
  project?: string;
  /** Token pool name. Default: 'default'. */
  pool?: string;
}

export class AGNOSProvider extends BaseProvider {
  readonly name: AIProviderName = 'agnos';
  private readonly baseUrl: string;
  private readonly agnosClient?: AgnosClient;
  private readonly tokenProject: string;
  private readonly tokenPool: string;

  constructor(
    config: ProviderConfig,
    logger?: SecureLogger,
    tokenBudget?: AGNOSProviderTokenBudgetConfig
  ) {
    super(config, logger);
    this.baseUrl = config.model.baseUrl ?? DEFAULT_BASE_URL;
    this.agnosClient = tokenBudget?.agnosClient;
    this.tokenProject = tokenBudget?.project ?? 'secureyeoman';
    this.tokenPool = tokenBudget?.pool ?? 'default';
  }

  protected async doChat(request: AIRequest): Promise<AIResponse> {
    const model = this.resolveModel(request);
    const body = buildOAIRequestBody(
      mapMessagesToOAI(request.messages),
      request.tools?.length ? mapToolsToOAI(request.tools) : undefined,
      model,
      this.resolveTemperature(request),
      this.resolveMaxTokens(request),
      false,
      request.stopSequences
    );

    await this.checkTokenBudget(body);

    const response = await this.fetchApi(body);
    const data = (await response.json()) as OAIChatResponse;
    const mapped = mapOAIResponse(data, model, 'agnos');

    await this.reportTokenUsage(mapped.usage.totalTokens);

    return mapped;
  }

  async *chatStream(request: AIRequest): AsyncGenerator<AIStreamChunk, void, unknown> {
    const model = this.resolveModel(request);
    const body = buildOAIRequestBody(
      mapMessagesToOAI(request.messages),
      request.tools?.length ? mapToolsToOAI(request.tools) : undefined,
      model,
      this.resolveTemperature(request),
      this.resolveMaxTokens(request),
      true,
      request.stopSequences
    );

    await this.checkTokenBudget(body);

    const response = await this.fetchApi(body);

    if (!response.body) {
      throw new InvalidResponseError('agnos', 'No response body for streaming');
    }

    yield* mapOAIStream(parseOAISSEStream(response.body.getReader(), new TextDecoder()));
  }

  // ─── Helpers ─────────────────────────────────────────────────

  private async fetchApi(body: Record<string, unknown>): Promise<Response> {
    const url = `${this.baseUrl}/v1/chat/completions`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.modelConfig.requestTimeoutMs),
      });

      if (!response.ok) {
        if (response.status === 429) {
          throw new ProviderUnavailableError('agnos', 429);
        }
        if (response.status >= 500) {
          throw new ProviderUnavailableError('agnos', response.status);
        }
        throw new InvalidResponseError(
          'agnos',
          `HTTP ${response.status}: ${await response.text().catch(() => '')}`
        );
      }

      return response;
    } catch (error) {
      if (error instanceof InvalidResponseError || error instanceof ProviderUnavailableError) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('ECONNREFUSED') || msg.includes('fetch failed')) {
        throw new ProviderUnavailableError(
          'agnos',
          undefined,
          error instanceof Error ? error : undefined
        );
      }
      throw error;
    }
  }

  // ─── Token Budget ───────────────────────────────────────────

  /**
   * Check and reserve token budget before inference. Best-effort — failures
   * are logged but never block the request.
   */
  private async checkTokenBudget(body: Record<string, unknown>): Promise<void> {
    if (!this.agnosClient) return;

    try {
      const estimated = Math.ceil(JSON.stringify(body).length / 4);
      const check = await this.agnosClient.tokenCheck(this.tokenProject, estimated, this.tokenPool);

      if (!check.allowed) {
        throw new ProviderUnavailableError(
          'agnos',
          429,
          new Error(
            `Token budget exceeded for pool "${this.tokenPool}" (remaining: ${check.remaining ?? 0})`
          )
        );
      }

      await this.agnosClient.tokenReserve(this.tokenProject, estimated, this.tokenPool);
    } catch (err) {
      // Re-throw budget exceeded errors
      if (err instanceof ProviderUnavailableError) throw err;
      // Best-effort — log but don't block inference
      this.logger?.debug?.(
        { error: err instanceof Error ? err.message : String(err) },
        'Token budget check failed (non-fatal)'
      );
    }
  }

  /**
   * Report actual token usage after inference. Best-effort — failures are swallowed.
   */
  private async reportTokenUsage(actualTokens: number): Promise<void> {
    if (!this.agnosClient || actualTokens <= 0) return;

    try {
      await this.agnosClient.tokenReport(this.tokenProject, actualTokens, this.tokenPool);
    } catch {
      // Best-effort — don't block on reporting failures
    }
  }
}
