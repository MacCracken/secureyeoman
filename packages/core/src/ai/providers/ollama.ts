/**
 * Ollama Local Provider
 *
 * Fetch-based implementation — no external SDK dependency.
 * Communicates with Ollama's REST API at /api/chat.
 * Streaming via NDJSON (newline-delimited JSON) response parsing.
 */

import { randomUUID } from 'node:crypto';
import type {
  AIRequest,
  AIResponse,
  AIStreamChunk,
  AIMessage,
  ToolCall,
  TokenUsage,
  Tool,
  AIProviderName,
} from '@secureyeoman/shared';
import { BaseProvider, type ProviderConfig } from './base.js';
import { ProviderUnavailableError, InvalidResponseError } from '../errors.js';
import type { SecureLogger } from '../../logging/logger.js';

const DEFAULT_BASE_URL = 'http://localhost:11434';

/**
 * How long Ollama may be silent during a download. It reports the progress all the
 * time, except while it checks the finished files, which takes minutes for a large
 * model. fetch gives up after 300 seconds by itself, without saying why.
 */
const PULL_SILENCE_MS = 290_000;

interface OllamaMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_name?: string;
  tool_calls?: { function: { name: string; arguments: Record<string, unknown> } }[];
}

interface OllamaChatResponse {
  model: string;
  message: {
    role: string;
    content: string;
    tool_calls?: { function: { name: string; arguments: Record<string, unknown> } }[];
  };
  done: boolean;
  total_duration?: number;
  prompt_eval_count?: number;
  eval_count?: number;
}

interface OllamaTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface OllamaModelInfo {
  id: string;
  size: number;
}

export interface OllamaPullProgress {
  status: string;
  digest?: string;
  total?: number;
  completed?: number;
  error?: string;
}

export class OllamaProvider extends BaseProvider {
  readonly name: AIProviderName = 'ollama';
  private readonly baseUrl: string;

  constructor(config: ProviderConfig, logger?: SecureLogger) {
    super(config, logger);
    this.baseUrl = config.model.baseUrl ?? DEFAULT_BASE_URL;
  }

  /**
   * Fetch locally downloaded models from Ollama's tags API.
   */
  static async fetchAvailableModels(baseUrl = DEFAULT_BASE_URL): Promise<OllamaModelInfo[]> {
    try {
      const res = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return [];
      const data = (await res.json()) as { models?: { name: string; size: number }[] };
      return (data.models ?? []).map((m) => ({
        id: m.name,
        size: m.size,
      }));
    } catch {
      return [];
    }
  }

  /**
   * Stream model pull progress from Ollama's pull API (NDJSON).
   * Yields OllamaPullProgress objects as the model downloads, which may take hours.
   * Throws on error lines, when Ollama falls silent, and when the download ends early.
   *
   * Ollama stops the download when `signal` is aborted or the caller stops
   * iterating, and goes on where it was the next time.
   */
  static async *pull(
    baseUrl: string,
    model: string,
    opts: { signal?: AbortSignal; silenceMs?: number } = {}
  ): AsyncGenerator<OllamaPullProgress, void, unknown> {
    const { signal, silenceMs = PULL_SILENCE_MS } = opts;
    const connection = new AbortController();
    const answer = async <T>(waitingFor: Promise<T>): Promise<T> => {
      const timer = setTimeout(() => {
        connection.abort(
          new Error(`Ollama has sent nothing for ${Math.round(silenceMs / 1000)} seconds`)
        );
      }, silenceMs);
      try {
        return await waitingFor;
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      const res = await answer(
        fetch(`${baseUrl}/api/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, stream: true }),
          signal: signal ? AbortSignal.any([signal, connection.signal]) : connection.signal,
        })
      );

      if (!res.ok) {
        throw new Error(`Ollama pull failed: HTTP ${res.status}`);
      }

      if (!res.body) {
        throw new Error('No response body for pull stream');
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let complete = false;

      for (let done = false; !done;) {
        const chunk = await answer(reader.read());
        done = chunk.done;
        buffer += decoder.decode(chunk.value, { stream: !done });
        const lines = buffer.split('\n');
        // The last line is complete only when nothing follows
        buffer = done ? '' : (lines.pop() ?? '');

        for (const line of lines) {
          if (!line.trim()) continue;
          const progress = JSON.parse(line) as OllamaPullProgress;
          if (progress.error) {
            throw new Error(progress.error);
          }
          complete = progress.status === 'success';
          yield progress;
        }
      }

      if (!complete) throw new Error('Ollama ended the download before it was complete');
    } finally {
      connection.abort();
    }
  }

  /**
   * Delete a locally downloaded model from Ollama.
   * Throws Error('Model not found') on 404.
   */
  static async deleteModel(baseUrl: string, model: string): Promise<void> {
    const res = await fetch(`${baseUrl}/api/delete`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: model }),
      signal: AbortSignal.timeout(15_000),
    });

    if (res.status === 404) {
      throw new Error('Model not found');
    }
    if (!res.ok) {
      throw new Error(`Ollama delete failed: HTTP ${res.status}`);
    }
  }

  protected async doChat(request: AIRequest): Promise<AIResponse> {
    const model = this.resolveModel(request);
    const body = this.buildRequestBody(request, model, false);

    const response = await this.fetchApi('/api/chat', body);
    const data = (await response.json()) as OllamaChatResponse;

    return this.mapResponse(data, model);
  }

  async *chatStream(request: AIRequest): AsyncGenerator<AIStreamChunk, void, unknown> {
    const model = this.resolveModel(request);
    const body = this.buildRequestBody(request, model, true);

    const response = await this.fetchApi('/api/chat', body);

    if (!response.body) {
      throw new InvalidResponseError('ollama', 'No response body for streaming');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const toolCalls: ToolCall[] = [];

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (!line.trim()) continue;

          let chunk: OllamaChatResponse;
          try {
            chunk = JSON.parse(line) as OllamaChatResponse;
          } catch {
            continue; // skip malformed JSON lines
          }

          if (chunk.message?.content) {
            yield { type: 'content_delta', content: chunk.message.content };
          }

          for (const toolCall of this.mapToolCalls(chunk)) {
            toolCalls.push(toolCall);
            yield { type: 'tool_call_delta', toolCall: { id: toolCall.id, name: toolCall.name } };
          }

          if (chunk.done) {
            const usage: TokenUsage = {
              inputTokens: chunk.prompt_eval_count ?? 0,
              outputTokens: chunk.eval_count ?? 0,
              cachedTokens: 0,
              totalTokens: (chunk.prompt_eval_count ?? 0) + (chunk.eval_count ?? 0),
            };
            yield {
              type: 'done',
              stopReason: toolCalls.length > 0 ? 'tool_use' : 'end_turn',
              usage,
              toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            };
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────

  private buildRequestBody(
    request: AIRequest,
    model: string,
    stream: boolean
  ): Record<string, unknown> {
    return {
      model,
      messages: this.mapMessages(request.messages),
      stream,
      options: {
        temperature: this.resolveTemperature(request),
        num_predict: this.resolveMaxTokens(request),
        ...(request.stopSequences?.length ? { stop: request.stopSequences } : {}),
      },
      ...(request.tools?.length ? { tools: this.mapTools(request.tools) } : {}),
    };
  }

  private mapMessages(messages: AIMessage[]): OllamaMessage[] {
    const toolNames = new Map<string, string>();
    return messages.map((msg): OllamaMessage => {
      if (msg.role === 'tool' && msg.toolResult) {
        // Ollama has no ids for calls: the name says which one the result belongs to
        return {
          role: 'tool',
          tool_name: toolNames.get(msg.toolResult.toolCallId),
          content: msg.toolResult.content,
        };
      }

      if (msg.role === 'assistant' && msg.toolCalls?.length) {
        for (const tc of msg.toolCalls) toolNames.set(tc.id, tc.name);
        return {
          role: 'assistant',
          content: msg.content ?? '',
          tool_calls: msg.toolCalls.map((tc) => ({
            function: { name: tc.name, arguments: tc.arguments },
          })),
        };
      }

      return {
        role: msg.role,
        content: msg.content ?? '',
      };
    });
  }

  private mapTools(tools: Tool[]): OllamaTool[] {
    return tools.map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description ?? '',
        parameters: t.parameters as Record<string, unknown>,
      },
    }));
  }

  private mapToolCalls(data: OllamaChatResponse): ToolCall[] {
    return (data.message?.tool_calls ?? []).map((tc) => ({
      id: `ollama-${randomUUID()}`,
      name: tc.function.name,
      arguments: tc.function.arguments ?? {},
    }));
  }

  private mapResponse(data: OllamaChatResponse, model: string): AIResponse {
    const toolCalls = this.mapToolCalls(data);

    const usage: TokenUsage = {
      inputTokens: data.prompt_eval_count ?? 0,
      outputTokens: data.eval_count ?? 0,
      cachedTokens: 0,
      totalTokens: (data.prompt_eval_count ?? 0) + (data.eval_count ?? 0),
    };

    return {
      id: `ollama-${Date.now()}`,
      content: data.message.content,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      usage,
      stopReason: toolCalls.length > 0 ? 'tool_use' : 'end_turn',
      model,
      provider: 'ollama',
    };
  }

  private async fetchApi(path: string, body: Record<string, unknown>): Promise<Response> {
    const url = `${this.baseUrl}${path}`;

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.modelConfig.requestTimeoutMs),
      });

      if (!response.ok) {
        if (response.status === 404) {
          throw new InvalidResponseError('ollama', `Model not found: ${body.model as string}`);
        }
        throw new ProviderUnavailableError('ollama', response.status);
      }

      return response;
    } catch (error) {
      if (error instanceof InvalidResponseError || error instanceof ProviderUnavailableError) {
        throw error;
      }

      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('ECONNREFUSED') || msg.includes('fetch failed')) {
        throw new ProviderUnavailableError(
          'ollama',
          undefined,
          error instanceof Error ? error : undefined
        );
      }
      throw error;
    }
  }
}
