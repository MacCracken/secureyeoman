/**
 * Google Gemini Provider
 *
 * Uses the @google/generative-ai package.
 * Maps functionDeclarations to unified Tool schema and
 * functionCall parts to unified ToolCall.
 */

import { randomUUID } from 'node:crypto';
import {
  GoogleGenerativeAI,
  type GenerativeModel,
  type Content,
  type Part,
  type FunctionCallPart,
  type FunctionDeclaration,
} from '@google/generative-ai';
import type {
  AIRequest,
  AIResponse,
  AIStreamChunk,
  ToolCall,
  TokenUsage,
  Tool,
  AIProviderName,
} from '@secureyeoman/shared';
import { BaseProvider, type ProviderConfig } from './base.js';
import {
  RateLimitError,
  AuthenticationError,
  ProviderUnavailableError,
  InvalidResponseError,
} from '../errors.js';
import type { SecureLogger } from '../../logging/logger.js';

export interface GeminiModelInfo {
  id: string;
  displayName: string;
  inputTokenLimit: number;
  outputTokenLimit: number;
}

/** The API sends and expects this field; the types of the SDK do not have it. */
type SignedCallPart = FunctionCallPart & { thoughtSignature?: string };

/**
 * Gemini 3 refuses a call that comes back without the signature it was given. Kept outside
 * of the provider: a fallback of a personality gets a new one for every round.
 */
const signatures = new WeakMap<ToolCall, { model: string; signature: string }>();

export class GeminiProvider extends BaseProvider {
  readonly name: AIProviderName = 'gemini';
  private readonly genAI: GoogleGenerativeAI;

  constructor(config: ProviderConfig, logger?: SecureLogger) {
    super(config, logger);
    this.genAI = new GoogleGenerativeAI(this.apiKey ?? '');
  }

  /**
   * Fetch available models from Google's ListModels REST API.
   * Filters to models that support `generateContent` (the method SecureYeoman uses).
   */
  static async fetchAvailableModels(apiKey: string): Promise<GeminiModelInfo[]> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}&pageSize=100`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return [];
    const data = (await res.json()) as { models?: Record<string, unknown>[] };
    return (data.models ?? [])
      .filter((m: Record<string, unknown>) =>
        (m.supportedGenerationMethods as string[] | undefined)?.includes('generateContent')
      )
      .map((m: Record<string, unknown>) => ({
        id: (m.name as string).replace('models/', ''),
        displayName: m.displayName as string,
        inputTokenLimit: m.inputTokenLimit as number,
        outputTokenLimit: m.outputTokenLimit as number,
      }));
  }

  protected async doChat(request: AIRequest): Promise<AIResponse> {
    try {
      const model = this.getModel(request);
      const { system, contents } = this.mapMessages(request);

      const result = await model.generateContent({
        contents,
        ...(system ? { systemInstruction: { role: 'user', parts: [{ text: system }] } } : {}),
      });

      const response = result.response;
      return this.mapResponse(response, this.resolveModel(request));
    } catch (error) {
      throw this.mapError(error);
    }
  }

  async *chatStream(request: AIRequest): AsyncGenerator<AIStreamChunk, void, unknown> {
    try {
      const model = this.getModel(request);
      const { system, contents } = this.mapMessages(request);
      const toolCalls: ToolCall[] = [];

      const result = await model.generateContentStream({
        contents,
        ...(system ? { systemInstruction: { role: 'user', parts: [{ text: system }] } } : {}),
      });

      try {
        for await (const chunk of result.stream) {
          const text = chunk.text();
          if (text) {
            yield { type: 'content_delta', content: text };
          }

          // Check for function calls in streamed chunks
          for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
            if ('functionCall' in part && part.functionCall) {
              const toolCall = this.mapToolCall(part, this.resolveModel(request));
              toolCalls.push(toolCall);
              yield { type: 'tool_call_delta', toolCall: { id: toolCall.id, name: toolCall.name } };
            }
          }
        }
      } finally {
        // Cleanup: Gemini SDK async iterator protocol handles stream closure
      }

      // Get final aggregated response for usage
      const aggregated = await result.response;
      const usage = this.mapUsage(aggregated);
      const stopReason = this.mapStopReason(aggregated, toolCalls);

      yield {
        type: 'done',
        stopReason,
        usage,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      };
    } catch (error) {
      throw this.mapError(error);
    }
  }

  // ─── Mapping Helpers ─────────────────────────────────────────

  private getModel(request: AIRequest): GenerativeModel {
    const modelName = this.resolveModel(request);
    const tools = request.tools?.length ? this.mapTools(request.tools) : undefined;

    return this.genAI.getGenerativeModel({
      model: modelName,
      generationConfig: {
        maxOutputTokens: this.resolveMaxTokens(request),
        temperature: this.resolveTemperature(request),
        ...(request.stopSequences?.length ? { stopSequences: request.stopSequences } : {}),
      },
      ...(tools ? { tools: [{ functionDeclarations: tools }] } : {}),
    });
  }

  private mapMessages(request: AIRequest): { system: string | undefined; contents: Content[] } {
    let system: string | undefined;
    const contents: Content[] = [];
    const toolNames = new Map<string, string>();
    let results: Part[] | undefined;
    const model = this.resolveModel(request);

    for (const msg of request.messages) {
      if (msg.role === 'system') {
        system = msg.content;
        continue;
      }

      if (msg.role === 'tool' && msg.toolResult) {
        const { toolCallId, content, isError } = msg.toolResult;
        // The results of calls made together have to come back together
        if (!results) {
          results = [];
          contents.push({ role: 'user', parts: results });
        }
        results.push({
          functionResponse: {
            name: toolNames.get(toolCallId) ?? toolCallId,
            response: { [isError ? 'error' : 'output']: content },
          },
        });
        continue;
      }
      results = undefined;

      if (msg.role === 'assistant') {
        const parts: Part[] = [];
        if (msg.content) {
          parts.push({ text: msg.content });
        }
        for (const [i, tc] of (msg.toolCalls ?? []).entries()) {
          toolNames.set(tc.id, tc.name);
          const part: SignedCallPart = { functionCall: { name: tc.name, args: tc.arguments } };
          const signed = signatures.get(tc);
          if (signed?.model === model) {
            part.thoughtSignature = signed.signature;
          } else if (i === 0 && model.includes('gemini-3')) {
            // The call of another model, which Gemini took over from: Google's way to say so
            part.thoughtSignature = 'skip_thought_signature_validator';
          }
          parts.push(part);
        }
        contents.push({ role: 'model', parts });
        continue;
      }

      // User messages
      contents.push({
        role: 'user',
        parts: [{ text: msg.content ?? '' }],
      });
    }

    return { system, contents };
  }

  private mapTools(tools: Tool[]): FunctionDeclaration[] {
    return tools.map((t) => ({
      name: t.name,
      description: t.description ?? '',
      // `parameters` knows few keywords and refuses a schema with others, such as $ref.
      // This one takes JSON Schema; the types of the SDK do not have it.
      parametersJsonSchema: t.parameters,
    }));
  }

  private mapToolCall(part: SignedCallPart, model: string): ToolCall {
    const toolCall: ToolCall = {
      id: `gemini-${randomUUID()}`,
      name: part.functionCall.name,
      arguments: (part.functionCall.args as Record<string, unknown>) ?? {},
    };
    if (part.thoughtSignature) {
      signatures.set(toolCall, { model, signature: part.thoughtSignature });
    }
    return toolCall;
  }

  private mapResponse(response: any, model: string): AIResponse {
    const candidates = response.candidates ?? [];
    const candidate = candidates[0];
    let content = '';
    const toolCalls: ToolCall[] = [];

    if (candidate?.content?.parts) {
      for (const part of candidate.content.parts) {
        if ('text' in part) {
          content += String(part.text);
        }
        if ('functionCall' in part && part.functionCall) {
          toolCalls.push(this.mapToolCall(part, model));
        }
      }
    }

    return {
      id: `gemini-${Date.now()}`,
      content,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      usage: this.mapUsage(response),
      stopReason: this.mapStopReason(response, toolCalls),
      model,
      provider: 'gemini',
    };
  }

  private mapUsage(response: any): TokenUsage {
    const meta = response.usageMetadata;
    return {
      inputTokens: meta?.promptTokenCount ?? 0,
      outputTokens: meta?.candidatesTokenCount ?? 0,
      cachedTokens: meta?.cachedContentTokenCount ?? 0,
      totalTokens: meta?.totalTokenCount ?? 0,
    };
  }

  private mapStopReason(response: any, toolCalls: ToolCall[]): AIResponse['stopReason'] {
    const reason = response.candidates?.[0]?.finishReason;
    switch (reason) {
      case 'STOP':
        // Gemini has no reason of its own for a stop that waits for tools
        return toolCalls.length > 0 ? 'tool_use' : 'end_turn';
      case 'MAX_TOKENS':
        return 'max_tokens';
      case 'SAFETY':
      case 'RECITATION':
        return 'error';
      default:
        return 'end_turn';
    }
  }

  private mapError(error: unknown): Error {
    if (error instanceof Error) {
      const msg = error.message.toLowerCase();
      if (msg.includes('429') || msg.includes('rate limit') || msg.includes('resource exhausted')) {
        return new RateLimitError('gemini', undefined, error);
      }
      if (msg.includes('401') || msg.includes('api key') || msg.includes('unauthorized')) {
        return new AuthenticationError('gemini', error);
      }
      if (msg.includes('503') || msg.includes('unavailable')) {
        return new ProviderUnavailableError('gemini', 503, error);
      }
      return new InvalidResponseError('gemini', error.message, error);
    }
    return new Error(String(error));
  }
}
