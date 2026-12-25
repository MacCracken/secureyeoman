/**
 * The Responses API of OpenAI: the request, and the events of the answer. The provider over
 * HTTP and the one over a WebSocket speak it in the same words.
 */

import type {
  AIMessage,
  AIRequest,
  AIResponse,
  AIStreamChunk,
  Tool,
  ToolCall,
} from '@secureyeoman/shared';
import {
  AuthenticationError,
  InvalidResponseError,
  ProviderUnavailableError,
  RateLimitError,
} from '../errors.js';
import { parseArguments } from './oai-compat.js';

interface ResponsesError {
  code?: string | null;
  message?: string;
}

/** An event of the stream, as far as it is read here. */
export interface ResponsesEvent extends ResponsesError {
  type: string;
  delta?: string;
  item?: { type?: string; call_id?: string; name?: string };
  response?: {
    output?: { type: string; call_id?: string; name?: string; arguments?: string }[];
    usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number } | null;
    error?: ResponsesError | null;
  };
  error?: ResponsesError;
}

/** Models that take `max_completion_tokens` and no temperature, and that can be told their effort. */
export function isReasoningModel(model: string): boolean {
  return /^(o\d|gpt-[5-9])/.test(model);
}

/**
 * From GPT-5.4 on, Chat Completions refuses tools unless the effort is `none`, which most of
 * these models do not start with and some do not take.
 */
export function needsResponsesApi(model: string, request: AIRequest): boolean {
  return !!request.tools?.length && /^gpt-(5\.([4-9]|\d\d)|[6-9])/.test(model);
}

/**
 * The output items of the answers that called tools, each kept under its first call. The
 * model wants its reasoning back with the results, and only the API can read it.
 */
const outputs = new WeakMap<ToolCall, { model: string; output: unknown[] }>();

/** The body of a request. The Responses API has no stop sequences. */
export function buildResponsesPayload(
  model: string,
  request: AIRequest,
  limits: { maxTokens: number; temperature: number }
): Record<string, unknown> {
  const reasoning = isReasoningModel(model);
  return {
    model,
    // Left out, OpenAI would keep the conversation on its servers
    store: false,
    max_output_tokens: limits.maxTokens,
    ...(request.tools?.length ? { tools: mapTools(request.tools) } : {}),
    ...(!reasoning ? { temperature: limits.temperature } : {}),
    ...(reasoning && request.reasoningEffort
      ? { reasoning: { effort: request.reasoningEffort } }
      : {}),
    input: mapResponsesInput(request.messages, model),
  };
}

export function mapResponsesInput(messages: AIMessage[], model: string): unknown[] {
  return messages.flatMap((msg): unknown[] => {
    if (msg.role === 'tool' && msg.toolResult) {
      return [
        {
          type: 'function_call_output',
          call_id: msg.toolResult.toolCallId,
          output: msg.toolResult.content,
        },
      ];
    }

    if (msg.role === 'assistant') {
      const answer = msg.toolCalls?.[0] && outputs.get(msg.toolCalls[0]);
      // Another model cannot be counted on to read the reasoning
      if (answer?.model === model) return answer.output;
      return [
        ...(msg.content
          ? [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: msg.content }],
              },
            ]
          : []),
        ...(msg.toolCalls ?? []).map((tc) => ({
          type: 'function_call',
          call_id: tc.id,
          name: tc.name,
          arguments: JSON.stringify(tc.arguments),
        })),
      ];
    }

    return [
      {
        type: 'message',
        role: msg.role === 'system' ? 'system' : 'user',
        content: [{ type: 'input_text', text: msg.content ?? '' }],
      },
    ];
  });
}

function mapTools(tools: Tool[]): unknown[] {
  return tools.map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    // Left out, the Responses API makes the schema strict, with every argument required
    strict: false,
  }));
}

/** Convert the events of a response into chunks. `done` comes last and is complete. */
export async function* mapResponsesStream(
  events: AsyncIterable<ResponsesEvent>,
  model: string
): AsyncGenerator<AIStreamChunk, void, unknown> {
  for await (const event of events) {
    switch (event.type) {
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        if (event.delta) yield { type: 'content_delta', content: event.delta };
        break;

      case 'response.output_item.added':
        if (event.item?.type === 'function_call') {
          yield {
            type: 'tool_call_delta',
            toolCall: { id: event.item.call_id ?? '', name: event.item.name ?? '' },
          };
        }
        break;

      case 'response.completed':
      case 'response.incomplete': {
        const output = event.response?.output ?? [];
        const toolCalls = output
          .filter(({ type }) => type === 'function_call')
          .map((item) => ({
            id: item.call_id ?? '',
            name: item.name ?? '',
            arguments: parseArguments(item.arguments),
          }));
        if (toolCalls[0]) outputs.set(toolCalls[0], { model, output });

        const { input_tokens = 0, output_tokens = 0, total_tokens } = event.response?.usage ?? {};
        const usage = {
          inputTokens: input_tokens,
          outputTokens: output_tokens,
          cachedTokens: 0,
          totalTokens: total_tokens ?? input_tokens + output_tokens,
        };
        yield { type: 'usage', usage };
        yield {
          type: 'done',
          stopReason:
            event.type === 'response.incomplete'
              ? 'max_tokens'
              : toolCalls.length > 0
                ? 'tool_use'
                : 'end_turn',
          usage,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        };
        return;
      }

      case 'error':
      case 'response.failed':
        throw mapResponsesError(event.error ?? event.response?.error ?? event);
    }
  }
  throw new ProviderUnavailableError(
    'openai',
    undefined,
    new Error('Connection closed before the response finished')
  );
}

/** The chunks as one answer. */
export async function collectResponse(
  chunks: AsyncIterable<AIStreamChunk>,
  model: string
): Promise<AIResponse> {
  let content = '';
  for await (const chunk of chunks) {
    if (chunk.type === 'content_delta') content += chunk.content;
    if (chunk.type === 'done') {
      return {
        id: `resp-${Date.now()}`,
        content,
        toolCalls: chunk.toolCalls,
        usage: chunk.usage!,
        stopReason: chunk.stopReason,
        model,
        provider: 'openai',
      };
    }
  }
  throw new ProviderUnavailableError('openai');
}

function mapResponsesError({ code, message }: ResponsesError): Error {
  switch (code) {
    case 'rate_limit_exceeded':
      return new RateLimitError('openai');
    case 'invalid_api_key':
    case 'authentication_error':
      return new AuthenticationError('openai');
    case 'server_error':
      return new ProviderUnavailableError('openai', 500);
    default:
      return new InvalidResponseError('openai', message ?? 'The response failed');
  }
}
