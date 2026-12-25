import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AnthropicProvider } from './anthropic.js';
import type { AIRequest, ModelConfig } from '@secureyeoman/shared';
import { RateLimitError, AuthenticationError, ProviderUnavailableError } from '../errors.js';

// Mock the Anthropic SDK
const mockCreate = vi.fn();
const mockStream = vi.fn();
const mockFetch = vi.fn();
const mockClientOptions = vi.fn();

vi.mock('@anthropic-ai/sdk', () => {
  class APIError extends Error {
    status: number;
    headers: Headers;
    constructor(status: number, message: string, headers: Record<string, string> = {}) {
      super(message);
      this.status = status;
      this.headers = new Headers(headers);
      this.name = 'APIError';
    }
  }

  class MockAnthropic {
    messages = { create: mockCreate, stream: mockStream };
    static APIError = APIError;
    constructor(opts?: any) {
      mockClientOptions(opts);
    }
  }

  return { default: MockAnthropic, APIError };
});

function makeConfig(): { model: ModelConfig; apiKey: string; retryConfig: { maxRetries: number } } {
  return {
    model: {
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      maxTokens: 1024,
      temperature: 0.7,
      maxRequestsPerMinute: 60,
      requestTimeoutMs: 30000,
      maxRetries: 0,
      retryDelayMs: 100,
    },
    apiKey: 'test-key',
    retryConfig: { maxRetries: 0 },
  };
}

const simpleRequest: AIRequest = {
  messages: [{ role: 'user', content: 'Hello' }],
  stream: false,
};

describe('AnthropicProvider', () => {
  let provider: AnthropicProvider;
  let mockClient: any;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new AnthropicProvider(makeConfig());
    // Use module-level mock fns directly
    mockClient = { messages: { create: mockCreate, stream: mockStream } };
  });

  describe('client', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const headers = () => mockClientOptions.mock.lastCall?.[0].defaultHeaders;

    it('stays on the API version that accepts temperature', () => {
      expect(headers()['anthropic-version']).toBe('2023-06-01');
    });

    it('sends the key as X-Api-Key and no bearer token', () => {
      vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
      new AnthropicProvider(makeConfig());
      expect(headers()).toMatchObject({ 'X-Api-Key': 'test-key', Authorization: null });
    });

    it('adds the gateway token when one is set', () => {
      vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'gateway-token');
      new AnthropicProvider(makeConfig());
      expect(headers()).toMatchObject({
        'X-Api-Key': 'test-key',
        Authorization: 'Bearer gateway-token',
      });
    });

    it('uses ANTHROPIC_API_KEY when no key is configured', () => {
      vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
      vi.stubEnv('ANTHROPIC_API_KEY', 'env-key');
      new AnthropicProvider({ ...makeConfig(), apiKey: undefined });
      expect(headers()).toMatchObject({ 'X-Api-Key': 'env-key', Authorization: null });
    });

    it('leaves the credential to the SDK when there is no key at all', () => {
      vi.stubEnv('ANTHROPIC_API_KEY', '');
      new AnthropicProvider({ ...makeConfig(), apiKey: undefined });
      expect(headers()).toEqual({ 'anthropic-version': '2023-06-01' });
    });

    it('leaves a header alone that ANTHROPIC_CUSTOM_HEADERS sets', () => {
      vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
      vi.stubEnv('ANTHROPIC_CUSTOM_HEADERS', 'X-Team: a\nauthorization: Bearer custom');
      new AnthropicProvider(makeConfig());
      expect(headers()).toEqual({ 'anthropic-version': '2023-06-01', 'X-Api-Key': 'test-key' });
    });

    it("leaves the SDK's own tracing off", () => {
      expect(mockClientOptions).toHaveBeenLastCalledWith(
        expect.objectContaining({ openTelemetry: false })
      );
    });
  });

  describe('chat', () => {
    it('should map a simple request and response', async () => {
      mockClient.messages.create.mockResolvedValue({
        id: 'msg_123',
        content: [{ type: 'text', text: 'Hello back!' }],
        usage: { input_tokens: 10, output_tokens: 15 },
        stop_reason: 'end_turn',
      });

      const response = await provider.chat(simpleRequest);

      expect(response.id).toBe('msg_123');
      expect(response.content).toBe('Hello back!');
      expect(response.usage.inputTokens).toBe(10);
      expect(response.usage.outputTokens).toBe(15);
      expect(response.usage.totalTokens).toBe(25);
      expect(response.stopReason).toBe('end_turn');
      expect(response.provider).toBe('anthropic');
    });

    it('should extract system messages', async () => {
      mockClient.messages.create.mockResolvedValue({
        id: 'msg_124',
        content: [{ type: 'text', text: 'response' }],
        usage: { input_tokens: 20, output_tokens: 10 },
        stop_reason: 'end_turn',
      });

      const request: AIRequest = {
        messages: [
          { role: 'system', content: 'You are helpful.' },
          { role: 'user', content: 'Hi' },
        ],
        stream: false,
      };

      await provider.chat(request);

      const callArgs = mockClient.messages.create.mock.calls[0][0];
      expect(callArgs.system).toEqual([
        { type: 'text', text: 'You are helpful.', cache_control: { type: 'ephemeral' } },
      ]);
      expect(callArgs.messages).toHaveLength(1);
      expect(callArgs.messages[0].role).toBe('user');
    });

    it('should map tool use blocks to ToolCall', async () => {
      mockClient.messages.create.mockResolvedValue({
        id: 'msg_125',
        content: [
          { type: 'text', text: 'Let me search.' },
          {
            type: 'tool_use',
            id: 'tool_1',
            name: 'search',
            input: { query: 'weather' },
          },
        ],
        usage: { input_tokens: 30, output_tokens: 20 },
        stop_reason: 'tool_use',
      });

      const response = await provider.chat(simpleRequest);

      expect(response.content).toBe('Let me search.');
      expect(response.toolCalls).toHaveLength(1);
      expect(response.toolCalls![0]).toEqual({
        id: 'tool_1',
        name: 'search',
        arguments: { query: 'weather' },
      });
      expect(response.stopReason).toBe('tool_use');
    });

    it('should read cache_read_input_tokens', async () => {
      mockClient.messages.create.mockResolvedValue({
        id: 'msg_126',
        content: [{ type: 'text', text: 'cached' }],
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: 80,
        },
        stop_reason: 'end_turn',
      });

      const response = await provider.chat(simpleRequest);
      expect(response.usage).toMatchObject({
        inputTokens: 180,
        cachedTokens: 80,
        outputTokens: 50,
        totalTokens: 230,
      });
    });

    it('should map tools to Anthropic format', async () => {
      mockClient.messages.create.mockResolvedValue({
        id: 'msg_127',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 10, output_tokens: 5 },
        stop_reason: 'end_turn',
      });

      const request: AIRequest = {
        messages: [{ role: 'user', content: 'Search for X' }],
        tools: [
          {
            name: 'search',
            description: 'Search the web',
            parameters: { type: 'object', properties: { query: { type: 'string' } } },
          },
        ],
        stream: false,
      };

      await provider.chat(request);

      const callArgs = mockClient.messages.create.mock.calls[0][0];
      expect(callArgs.tools).toHaveLength(1);
      expect(callArgs.tools[0].name).toBe('search');
    });
  });

  describe('chatStream', () => {
    it('yields content_delta and done chunks', async () => {
      const finalMsg = {
        content: [],
        usage: { input_tokens: 10, output_tokens: 20 },
        stop_reason: 'end_turn',
      };
      async function* mockStreamEvents() {
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello ' } };
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'world' } };
        yield { type: 'message_delta', delta: {} };
      }
      const streamObj = Object.assign(mockStreamEvents(), {
        finalMessage: vi.fn().mockResolvedValue(finalMsg),
      });
      mockStream.mockReturnValueOnce(streamObj);

      const chunks: any[] = [];
      for await (const chunk of provider.chatStream(simpleRequest)) {
        chunks.push(chunk);
      }
      expect(chunks.filter((c) => c.type === 'content_delta')).toHaveLength(2);
      expect(chunks.some((c) => c.type === 'done')).toBe(true);
    });

    it('yields tool_call_delta for tool_use blocks', async () => {
      const finalMsg = {
        content: [{ type: 'tool_use', id: 'tc-1', name: 'search', input: { q: '' } }],
        usage: { input_tokens: 10, output_tokens: 5 },
        stop_reason: 'tool_use',
      };
      async function* mockStreamEvents() {
        yield {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'tc-1', name: 'search' },
        };
        yield {
          type: 'content_block_delta',
          delta: { type: 'input_json_delta', partial_json: '{"q"' },
        };
        yield { type: 'message_delta', delta: {} };
      }
      const streamObj = Object.assign(mockStreamEvents(), {
        finalMessage: vi.fn().mockResolvedValue(finalMsg),
      });
      mockStream.mockReturnValueOnce(streamObj);

      const chunks: any[] = [];
      for await (const chunk of provider.chatStream(simpleRequest)) {
        chunks.push(chunk);
      }
      expect(chunks.some((c) => c.type === 'tool_call_delta')).toBe(true);
    });

    it('propagates mapped errors', async () => {
      const { APIError } = await import('@anthropic-ai/sdk');
      mockStream.mockImplementationOnce(() => {
        throw new (APIError as any)(429, 'rate limited', {});
      });
      await expect(async () => {
        for await (const _ of provider.chatStream(simpleRequest)) {
          /* consume */
        }
      }).rejects.toThrow(RateLimitError);
    });
  });

  describe('message mapping', () => {
    it('maps tool role messages to user with tool_result', async () => {
      mockCreate.mockResolvedValueOnce({
        id: 'r1',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 5, output_tokens: 5 },
        stop_reason: 'end_turn',
      });
      const request: AIRequest = {
        messages: [
          {
            role: 'tool',
            content: 'result',
            toolResult: { toolCallId: 'tc-1', content: 'search result' },
          },
        ],
        stream: false,
      };
      await provider.chat(request);
      const callArgs = mockCreate.mock.calls[0][0];
      expect(callArgs.messages[0].role).toBe('user');
      expect(callArgs.messages[0].content[0].type).toBe('tool_result');
    });

    it('maps assistant messages with tool calls', async () => {
      mockCreate.mockResolvedValueOnce({
        id: 'r1',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 5, output_tokens: 5 },
        stop_reason: 'end_turn',
      });
      const request: AIRequest = {
        messages: [
          {
            role: 'assistant',
            content: 'Let me search',
            toolCalls: [{ id: 'tc-1', name: 'search', arguments: { query: 'hello' } }],
          },
        ],
        stream: false,
      };
      await provider.chat(request);
      const callArgs = mockCreate.mock.calls[0][0];
      expect(callArgs.messages[0].role).toBe('assistant');
      expect(callArgs.messages[0].content.some((b: any) => b.type === 'tool_use')).toBe(true);
    });

    it('maps stop sequences', async () => {
      mockCreate.mockResolvedValueOnce({
        id: 'r1',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 5, output_tokens: 5 },
        stop_reason: 'end_turn',
      });
      await provider.chat({
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
        stopSequences: ['END'],
      });
      const callArgs = mockCreate.mock.calls[0][0];
      expect(callArgs.stop_sequences).toEqual(['END']);
    });
  });

  describe('stopReason mapping', () => {
    it('maps max_tokens', async () => {
      mockCreate.mockResolvedValueOnce({
        id: 'r1',
        content: [{ type: 'text', text: 'truncated' }],
        usage: { input_tokens: 5, output_tokens: 1000 },
        stop_reason: 'max_tokens',
      });
      const response = await provider.chat(simpleRequest);
      expect(response.stopReason).toBe('max_tokens');
    });

    it('maps stop_sequence', async () => {
      mockCreate.mockResolvedValueOnce({
        id: 'r1',
        content: [{ type: 'text', text: 'END' }],
        usage: { input_tokens: 5, output_tokens: 5 },
        stop_reason: 'stop_sequence',
      });
      const response = await provider.chat(simpleRequest);
      expect(response.stopReason).toBe('stop_sequence');
    });

    it('maps unknown to end_turn', async () => {
      mockCreate.mockResolvedValueOnce({
        id: 'r1',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 5, output_tokens: 5 },
        stop_reason: 'unknown_reason',
      });
      const response = await provider.chat(simpleRequest);
      expect(response.stopReason).toBe('end_turn');
    });
  });

  describe('error handling', () => {
    it('should map 429 to RateLimitError', async () => {
      const { APIError } = await import('@anthropic-ai/sdk');
      mockClient.messages.create.mockRejectedValue(new (APIError as any)(429, 'rate limited'));

      await expect(provider.chat(simpleRequest)).rejects.toThrow(RateLimitError);
    });

    it('should map 401 to AuthenticationError', async () => {
      const { APIError } = await import('@anthropic-ai/sdk');
      mockClient.messages.create.mockRejectedValue(new (APIError as any)(401, 'unauthorized'));

      await expect(provider.chat(simpleRequest)).rejects.toThrow(AuthenticationError);
    });

    it('should map 503 to ProviderUnavailableError', async () => {
      const { APIError } = await import('@anthropic-ai/sdk');
      mockClient.messages.create.mockRejectedValue(new (APIError as any)(503, 'overloaded'));

      await expect(provider.chat(simpleRequest)).rejects.toThrow(ProviderUnavailableError);
    });

    it('should map 400 token error to TokenLimitError', async () => {
      const { APIError } = await import('@anthropic-ai/sdk');
      const { TokenLimitError } = await import('../errors.js');
      mockClient.messages.create.mockRejectedValue(
        new (APIError as any)(400, 'context exceeded token limit')
      );
      await expect(provider.chat(simpleRequest)).rejects.toThrow(TokenLimitError);
    });

    it('should map 529 to ProviderUnavailableError', async () => {
      const { APIError } = await import('@anthropic-ai/sdk');
      mockClient.messages.create.mockRejectedValue(new (APIError as any)(529, 'overloaded'));
      await expect(provider.chat(simpleRequest)).rejects.toThrow(ProviderUnavailableError);
    });

    it('should map 400 non-token error to InvalidResponseError', async () => {
      const { APIError } = await import('@anthropic-ai/sdk');
      const { InvalidResponseError } = await import('../errors.js');
      mockClient.messages.create.mockRejectedValue(new (APIError as any)(400, 'bad request'));
      await expect(provider.chat(simpleRequest)).rejects.toThrow(InvalidResponseError);
    });

    it('should rethrow non-Error as Error', async () => {
      mockClient.messages.create.mockRejectedValue('plain string error');
      await expect(provider.chat(simpleRequest)).rejects.toThrow('plain string error');
    });

    it('should rethrow regular Error as-is', async () => {
      mockClient.messages.create.mockRejectedValue(new Error('network timeout'));
      await expect(provider.chat(simpleRequest)).rejects.toThrow('network timeout');
    });

    it('maps 429 with retry-after header to RateLimitError', async () => {
      const { APIError } = await import('@anthropic-ai/sdk');
      mockClient.messages.create.mockRejectedValue(
        new (APIError as any)(429, 'rate limited', { 'retry-after': '30' })
      );
      await expect(provider.chat(simpleRequest)).rejects.toMatchObject({
        name: 'RateLimitError',
        retryAfter: 30,
      });
    });
  });

  describe('fetchAvailableModels', () => {
    beforeEach(() => {
      vi.stubGlobal('fetch', mockFetch);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should return claude-* models only', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({
          data: [
            { id: 'claude-sonnet-4-20250514', display_name: 'Claude Sonnet 4' },
            { id: 'claude-haiku-3-5-20241022', display_name: 'Claude Haiku 3.5' },
            { id: 'not-a-claude-model', display_name: 'Other Model' },
          ],
        }),
      });

      const models = await AnthropicProvider.fetchAvailableModels('test-key');

      expect(models).toHaveLength(2);
      expect(models[0].id).toBe('claude-sonnet-4-20250514');
      expect(models[0].displayName).toBe('Claude Sonnet 4');
      expect(models[1].id).toBe('claude-haiku-3-5-20241022');
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.anthropic.com/v1/models',
        expect.objectContaining({
          headers: expect.objectContaining({ 'x-api-key': 'test-key' }),
        })
      );
    });

    it('should return empty array on fetch failure', async () => {
      mockFetch.mockResolvedValue({ ok: false, status: 401 });

      const models = await AnthropicProvider.fetchAvailableModels('bad-key');
      expect(models).toEqual([]);
    });

    it('should return empty array on network error', async () => {
      mockFetch.mockRejectedValue(new Error('network error'));

      const models = await AnthropicProvider.fetchAvailableModels('test-key');
      expect(models).toEqual([]);
    });
  });
});
