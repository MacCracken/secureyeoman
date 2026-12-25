/**
 * Anthropic Claude Provider
 *
 * Uses the @anthropic-ai/sdk package (already installed).
 * Maps native tool_use blocks to the unified ToolCall format.
 * Reads cache_read_input_tokens for cached token tracking.
 */

import Anthropic from '@anthropic-ai/sdk';
import type {
  AIRequest,
  AIResponse,
  AIStreamChunk,
  AIMessage,
  ToolCall,
  TokenUsage,
  Tool,
  AIProviderName,
  ThinkingBlock,
} from '@secureyeoman/shared';
import { BaseProvider, type ProviderConfig } from './base.js';
import {
  RateLimitError,
  TokenLimitError,
  AuthenticationError,
  ProviderUnavailableError,
  InvalidResponseError,
} from '../errors.js';
import type { SecureLogger } from '../../logging/logger.js';

/**
 * API version sent with every Messages request.
 *
 * SDK 1.x defaults to `2026-10-21`, which rejects any request that carries
 * `temperature`, on every model. Temperature is a user-facing setting here
 * (model config, personality, per request), so stay on the version that
 * accepts it until that setting is dropped for this provider.
 */
const ANTHROPIC_API_VERSION = '2023-06-01';

/**
 * Version and credentials for every request.
 *
 * SDK 1.x sends one credential, the key, as a bearer token. A gateway behind
 * ANTHROPIC_BASE_URL reads the key from `X-Api-Key` and its own token, if it has
 * one, from `Authorization`, so keep sending those.
 */
function anthropicHeaders(configuredKey: string | undefined): Record<string, string | null> {
  const headers: Record<string, string | null> = { 'anthropic-version': ANTHROPIC_API_VERSION };
  const apiKey = configuredKey ?? (process.env.ANTHROPIC_API_KEY?.trim() || undefined);
  // Without a key the SDK looks for another credential, or reports that there is none.
  if (apiKey !== undefined) {
    const gatewayToken = process.env.ANTHROPIC_AUTH_TOKEN?.trim();
    headers['X-Api-Key'] = apiKey;
    headers.Authorization = gatewayToken ? `Bearer ${gatewayToken}` : null;
  }
  // The SDK adds the headers of this variable itself, but lets ours replace them.
  const custom = new Set(
    process.env.ANTHROPIC_CUSTOM_HEADERS?.split('\n').map((line) =>
      line.split(':', 1)[0]?.trim().toLowerCase()
    )
  );
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !custom.has(name.toLowerCase()))
  );
}

/** SDK 1.x types no longer list `temperature`; the API version above still takes it. */
type WithTemperature<T> = T & { temperature?: number };

/**
 * Models that take `temperature` and a thinking budget: up to Opus 4.6, Sonnet 4.6
 * and Haiku 4.5. Every later model answers 400 to both, so the old ones are listed
 * and an id we do not know counts as a current model.
 */
const TAKES_TEMPERATURE_AND_BUDGET =
  /^claude-(?:instant|2|3|(?:opus|sonnet|haiku)-4(?:-[0-6])?(?:-\d{8})?$)/;

export interface AnthropicModelInfo {
  id: string;
  displayName: string;
}

export class AnthropicProvider extends BaseProvider {
  readonly name: AIProviderName = 'anthropic';
  private readonly client: Anthropic;

  constructor(config: ProviderConfig, logger?: SecureLogger) {
    super(config, logger);
    this.client = new Anthropic({
      apiKey: this.apiKey,
      timeout: this.modelConfig.requestTimeoutMs,
      defaultHeaders: anthropicHeaders(this.apiKey),
      // AIClient already traces each call. The SDK's own tracing would add a
      // second span and send our trace ids to the API.
      openTelemetry: false,
    });
  }

  /**
   * Fetch available models from Anthropic's Models API.
   * Filters to claude-* models only.
   */
  static async fetchAvailableModels(apiKey: string): Promise<AnthropicModelInfo[]> {
    try {
      const res = await fetch('https://api.anthropic.com/v1/models', {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as { data?: { id: string; display_name?: string }[] };
      return (data.data ?? [])
        .filter((m) => m.id.startsWith('claude-'))
        .map((m) => ({
          id: m.id,
          displayName: m.display_name ?? m.id,
        }));
    } catch {
      return [];
    }
  }

  /** The sampling and thinking parameters that the model accepts. */
  private samplingAndThinking(
    request: AIRequest,
    model: string
  ): { temperature?: number; thinking?: Anthropic.ThinkingConfigParam } {
    const budget = request.thinkingBudgetTokens;
    if (!TAKES_TEMPERATURE_AND_BUDGET.test(model)) {
      // The model decides how much to think. Its thinking text is empty unless asked for.
      return budget ? { thinking: { type: 'adaptive', display: 'summarized' } } : {};
    }
    // Anthropic requires temperature === 1 when a thinking budget is set
    if (budget) return { temperature: 1, thinking: { type: 'enabled', budget_tokens: budget } };
    return { temperature: this.resolveTemperature(request) };
  }

  protected async doChat(request: AIRequest): Promise<AIResponse> {
    try {
      const { system, messages } = this.mapMessages(request.messages);
      const model = this.resolveModel(request);
      const cachedSystem = this.buildCachedSystem(system);

      const params: WithTemperature<Anthropic.MessageCreateParamsNonStreaming> = {
        model,
        max_tokens: this.resolveMaxTokens(request),
        ...this.samplingAndThinking(request, model),
        messages,
        ...(cachedSystem ? { system: cachedSystem } : {}),
        ...(request.tools?.length ? { tools: this.mapToolsCached(request.tools) } : {}),
        ...(request.stopSequences?.length ? { stop_sequences: request.stopSequences } : {}),
      };

      const response = await this.client.messages.create(params);

      return this.mapResponse(response, model);
    } catch (error) {
      throw this.mapError(error);
    }
  }

  async *chatStream(request: AIRequest): AsyncGenerator<AIStreamChunk, void, unknown> {
    const { system, messages } = this.mapMessages(request.messages);
    const model = this.resolveModel(request);
    const cachedSystem = this.buildCachedSystem(system);

    const params: WithTemperature<Anthropic.MessageCreateParamsStreaming> = {
      model,
      max_tokens: this.resolveMaxTokens(request),
      ...this.samplingAndThinking(request, model),
      messages,
      stream: true,
      ...(cachedSystem ? { system: cachedSystem } : {}),
      ...(request.tools?.length ? { tools: this.mapToolsCached(request.tools) } : {}),
      ...(request.stopSequences?.length ? { stop_sequences: request.stopSequences } : {}),
    };

    try {
      const stream = this.client.messages.stream(params);

      let currentToolId = '';
      let currentToolName = '';
      let _currentToolArgs = '';
      let _inThinkingBlock = false;

      try {
        for await (const event of stream) {
          if (event.type === 'content_block_start') {
            const block = event.content_block as unknown as Record<string, unknown>;
            if (block.type === 'tool_use') {
              currentToolId = block.id as string;
              currentToolName = block.name as string;
              _currentToolArgs = '';
              _inThinkingBlock = false;
            } else if (block.type === 'thinking') {
              _inThinkingBlock = true;
            } else {
              _inThinkingBlock = false;
            }
          } else if (event.type === 'content_block_delta') {
            const delta = event.delta as unknown as Record<string, unknown>;
            if (delta.type === 'thinking_delta') {
              yield { type: 'thinking_delta', thinking: (delta.thinking as string) ?? '' };
            } else if (delta.type === 'text_delta') {
              _inThinkingBlock = false;
              yield { type: 'content_delta', content: (delta.text as string) ?? '' };
            } else if (delta.type === 'input_json_delta') {
              _currentToolArgs += (delta.partial_json as string) ?? '';
              yield {
                type: 'tool_call_delta',
                toolCall: { id: currentToolId, name: currentToolName },
              };
            }
          } else if (event.type === 'content_block_stop') {
            _inThinkingBlock = false;
          } else if (event.type === 'message_delta') {
            const finalMessage = await stream.finalMessage();
            const usage = this.mapUsage(finalMessage.usage);

            // Extract complete tool calls and thinking blocks from the final message
            const doneToolCalls: ToolCall[] = [];
            const doneThinkingBlocks: ThinkingBlock[] = [];
            for (const rawFinalBlock of finalMessage.content) {
              const fb = rawFinalBlock as unknown as Record<string, unknown>;
              if (fb.type === 'tool_use') {
                doneToolCalls.push({
                  id: fb.id as string,
                  name: fb.name as string,
                  arguments: fb.input as Record<string, unknown>,
                });
              } else {
                const thinkingBlock = this.mapThinkingBlock(rawFinalBlock);
                if (thinkingBlock) doneThinkingBlocks.push(thinkingBlock);
              }
            }

            yield {
              type: 'done',
              stopReason: this.mapStopReason(finalMessage.stop_reason),
              ...this.refusalReason(finalMessage),
              usage,
              ...(doneToolCalls.length > 0 ? { toolCalls: doneToolCalls } : {}),
              ...(doneThinkingBlocks.length > 0 ? { thinkingBlocks: doneThinkingBlocks } : {}),
            };
          }
        }
      } finally {
        // Cleanup: abort the Anthropic SDK stream if the consumer stopped iterating early
        if (typeof stream.abort === 'function') stream.abort();
      }
    } catch (error) {
      throw this.mapError(error);
    }
  }

  // ─── Mapping Helpers ─────────────────────────────────────────

  /**
   * Build a cache-enabled system parameter for Anthropic prompt caching.
   * Splits the system prompt into a cacheable block with cache_control: ephemeral,
   * so repeated calls with the same system prompt pay 90% less for cached input tokens.
   */
  private buildCachedSystem(
    system: string | undefined
  ): Anthropic.MessageCreateParams['system'] | undefined {
    if (!system) return undefined;
    return [
      {
        type: 'text' as const,
        text: system,
        cache_control: { type: 'ephemeral' as const },
      },
    ];
  }

  private mapMessages(messages: AIMessage[]): {
    system: string | undefined;
    messages: Anthropic.MessageParam[];
  } {
    let system: string | undefined;
    const mapped: Anthropic.MessageParam[] = [];
    let results: Anthropic.ToolResultBlockParam[] | undefined;

    for (const msg of messages) {
      if (msg.role === 'system') {
        system = msg.content;
        continue;
      }

      if (msg.role === 'tool' && msg.toolResult) {
        // One message for the results of calls made together: Claude learns from separate
        // ones to stop making calls together
        if (!results) {
          results = [];
          mapped.push({ role: 'user', content: results });
        }
        results.push({
          type: 'tool_result',
          tool_use_id: msg.toolResult.toolCallId,
          content: msg.toolResult.content,
          is_error: msg.toolResult.isError,
        });
        continue;
      }
      results = undefined;

      if (msg.role === 'assistant' && (msg.toolCalls?.length || msg.thinkingBlocks?.length)) {
        // Anthropic requires thinking blocks BEFORE text and tool_use blocks
        const content: Anthropic.ContentBlock[] = [
          ...(msg.thinkingBlocks ?? []).map((tb): Anthropic.ContentBlock =>
            tb.redactedData === undefined
              ? { type: 'thinking', thinking: tb.thinking, signature: tb.signature }
              : { type: 'redacted_thinking', data: tb.redactedData }
          ),
          ...(msg.content
            ? [{ type: 'text' as const, text: msg.content } as unknown as Anthropic.ContentBlock]
            : []),
          ...(msg.toolCalls ?? []).map(
            (tc) =>
              ({
                type: 'tool_use',
                id: tc.id,
                name: tc.name,
                input: tc.arguments,
              }) as unknown as Anthropic.ContentBlock
          ),
        ];
        mapped.push({ role: 'assistant', content });
        continue;
      }

      mapped.push({
        role: msg.role as 'user' | 'assistant',
        content: msg.content ?? '',
      });
    }

    return { system, messages: mapped };
  }

  private mapTools(tools: Tool[]): Anthropic.Tool[] {
    return tools.map((t) => ({
      name: t.name,
      description: t.description ?? '',
      input_schema: t.parameters as Anthropic.Tool['input_schema'],
    }));
  }

  /**
   * Map tools with cache_control on the last tool definition.
   * Anthropic caches everything up to and including the block marked ephemeral,
   * so marking the last tool caches the entire tool array + system prompt.
   */
  private mapToolsCached(tools: Tool[]): Anthropic.Tool[] {
    const mapped = this.mapTools(tools);
    if (mapped.length > 0) {
      const last = mapped[mapped.length - 1];
      mapped[mapped.length - 1] = {
        ...last,
        cache_control: { type: 'ephemeral' as const },
      } as Anthropic.Tool;
    }
    return mapped;
  }

  private mapResponse(response: Anthropic.Message, model: string): AIResponse {
    let content = '';
    let thinkingText = '';
    const toolCalls: ToolCall[] = [];
    const thinkingBlocks: ThinkingBlock[] = [];

    for (const rawBlock of response.content) {
      const block = rawBlock as unknown as Record<string, unknown>;
      if (block.type === 'text') {
        content += block.text as string;
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id as string,
          name: block.name as string,
          arguments: block.input as Record<string, unknown>,
        });
      } else {
        const thinkingBlock = this.mapThinkingBlock(rawBlock);
        if (thinkingBlock) {
          thinkingText += thinkingBlock.thinking;
          thinkingBlocks.push(thinkingBlock);
        }
      }
    }

    return {
      id: response.id,
      content,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      usage: this.mapUsage(response.usage),
      stopReason: this.mapStopReason(response.stop_reason),
      ...this.refusalReason(response),
      model,
      provider: 'anthropic',
      ...(thinkingText ? { thinkingContent: thinkingText } : {}),
      ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
    };
  }

  /** Redacted blocks too: a tool turn that comes back with only some of its blocks is a 400. */
  private mapThinkingBlock(block: Anthropic.ContentBlock): ThinkingBlock | undefined {
    if (block.type === 'thinking') {
      return { thinking: block.thinking, signature: block.signature ?? '' };
    }
    if (block.type === 'redacted_thinking') {
      return { thinking: '', signature: '', redactedData: block.data };
    }
    return undefined;
  }

  private mapUsage(usage: Anthropic.Usage): TokenUsage {
    const usageRecord = usage as unknown as Record<string, unknown>;
    const cached = usageRecord.cache_read_input_tokens as number | undefined;
    const thinking = usageRecord.thinking_input_tokens as number | undefined;
    // input_tokens is only what follows the last cache breakpoint. Our count is the whole
    // prompt, cached tokens included: the price tier and the daily limit depend on it.
    const cacheWriteTokens = usage.cache_creation_input_tokens ?? 0;
    const inputTokens = usage.input_tokens + (cached ?? 0) + cacheWriteTokens;
    return {
      inputTokens,
      outputTokens: usage.output_tokens,
      cachedTokens: cached ?? 0,
      ...(cacheWriteTokens > 0 && { cacheWriteTokens }),
      totalTokens: inputTokens + usage.output_tokens,
      thinkingTokens: thinking ?? 0,
    };
  }

  private mapStopReason(reason: string | null): AIResponse['stopReason'] {
    switch (reason) {
      case 'end_turn':
        return 'end_turn';
      case 'tool_use':
        return 'tool_use';
      case 'max_tokens':
        return 'max_tokens';
      case 'stop_sequence':
        return 'stop_sequence';
      case 'refusal':
        return 'refusal';
      default:
        return 'end_turn';
    }
  }

  /** Why the API declined, when it says so. The details can be missing on a refusal. */
  private refusalReason(message: Anthropic.Message): { refusalReason?: string } {
    const reason = message.stop_details?.explanation ?? message.stop_details?.category;
    return reason ? { refusalReason: reason } : {};
  }

  private mapError(error: unknown): Error {
    if (error instanceof Anthropic.APIError) {
      if (error.status === 429) {
        const seconds = parseInt(error.headers?.get('retry-after') ?? '', 10);
        return new RateLimitError('anthropic', Number.isNaN(seconds) ? undefined : seconds, error);
      }
      if (error.status === 401) {
        return new AuthenticationError('anthropic', error);
      }
      if (error.status === 400 && error.message.includes('token')) {
        return new TokenLimitError('anthropic', error);
      }
      if (error.status === 502 || error.status === 503 || error.status === 529) {
        return new ProviderUnavailableError('anthropic', error.status, error);
      }
      return new InvalidResponseError('anthropic', error.message, error);
    }
    return error instanceof Error ? error : new Error(String(error));
  }
}
