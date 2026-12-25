/**
 * A round of tool calls against a local server, for each kind of provider: what the model
 * is offered, the calls it streams back, and the request that brings it the results.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ModelConfigSchema,
  type AIMessage,
  type AIRequest,
  type AIStreamChunk,
  type ModelConfig,
  type Tool,
  type ToolCall,
} from '@secureyeoman/shared';
import type { AIProvider } from './base.js';
import { AnthropicProvider } from './anthropic.js';
import { DeepSeekProvider } from './deepseek.js';
import { GeminiProvider } from './gemini.js';
import { OllamaProvider } from './ollama.js';
import { OpenAIProvider } from './openai.js';

let server: Server;
let base: string;
let sent: any[];
let answers: string[];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d: Buffer) => (body += d.toString()));
    req.on('end', () => {
      sent.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(answers.shift());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  sent = [];
  answers = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const sse = (...events: object[]) =>
  events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';

const config = (model: Partial<ModelConfig>) => ({
  model: ModelConfigSchema.parse(model),
  apiKey: 'test-key',
  retryConfig: { maxRetries: 0 },
});

/** `path` is optional: a model that is made to send it for every call invents one. */
const TOOL: Tool = {
  name: 'read',
  description: 'Reads',
  parameters: {
    type: 'object',
    properties: { path: { $ref: '#/$defs/path' } },
    $defs: { path: { type: 'string' } },
  } as unknown as Tool['parameters'],
};

async function stream(provider: AIProvider, messages: AIMessage[]): Promise<AIStreamChunk[]> {
  const request: AIRequest = { messages, tools: [TOOL], stream: true };
  const chunks: AIStreamChunk[] = [];
  for await (const chunk of provider.chatStream(request)) chunks.push(chunk);
  return chunks;
}

/** One round: the model calls `read` twice, the second call fails, the model answers. */
async function round(provider: AIProvider) {
  const messages: AIMessage[] = [{ role: 'user', content: 'Read both' }];
  const done = (await stream(provider, messages)).at(-1);
  if (done?.type !== 'done') throw new Error('no done chunk');
  const calls = done.toolCalls ?? [];
  messages.push({ role: 'assistant', content: '', toolCalls: calls });
  for (const [i, { id }] of calls.entries()) {
    messages.push({
      role: 'tool',
      toolResult: { toolCallId: id, content: `result ${i}`, isError: i === 1 },
    });
  }
  const answer = await stream(provider, messages);
  return { done, calls, answer };
}

const BOTH = [
  { name: 'read', arguments: { path: '/a' } },
  { name: 'read', arguments: { path: '/b' } },
];

describe('OpenAI', () => {
  const chunk = (delta: object, finish_reason: string | null = null) => ({
    choices: [{ index: 0, delta, finish_reason }],
  });
  const call = (index: number, id: string | undefined, args: string) =>
    chunk({
      tool_calls: [
        {
          index,
          ...(id ? { id } : {}),
          function: { ...(id ? { name: 'read' } : {}), arguments: args },
        },
      ],
    });
  const twoCalls = sse(
    call(0, 'c1', ''),
    call(0, undefined, '{"path":'),
    call(0, undefined, '"/a"}'),
    call(1, 'c2', '{"path":"/b"}'),
    chunk({}, 'tool_calls'),
    { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }
  );

  it('gets every call with its arguments, and gives every result back under its id', async () => {
    answers = [twoCalls, sse(chunk({ content: 'Done' }), chunk({}, 'stop'))];
    const { done, calls, answer } = await round(
      new OpenAIProvider(config({ provider: 'openai', model: 'gpt-4o', baseUrl: base }))
    );

    expect(calls).toMatchObject(BOTH);
    expect(done).toMatchObject({ stopReason: 'tool_use', usage: { totalTokens: 10 } });
    expect(sent[1].messages.slice(1)).toMatchObject([
      { role: 'assistant', tool_calls: [{ id: 'c1' }, { id: 'c2' }] },
      { role: 'tool', tool_call_id: 'c1', content: 'result 0' },
      { role: 'tool', tool_call_id: 'c2', content: 'result 1' },
    ]);
    expect(answer).toContainEqual({ type: 'content_delta', content: 'Done' });
  });

  it.each(['o3', 'o4-mini', 'gpt-5.2'])(
    'sends %s the limit under the name that a reasoning model accepts, and no temperature',
    async (model) => {
      answers = [sse(chunk({}, 'stop'))];
      await stream(
        new OpenAIProvider(config({ provider: 'openai', model, baseUrl: base, maxTokens: 500 })),
        [{ role: 'user', content: 'Hi' }]
      );
      expect(sent[0]).toMatchObject({ max_completion_tokens: 500 });
      expect(sent[0]).not.toHaveProperty('max_tokens');
      expect(sent[0]).not.toHaveProperty('temperature');
    }
  );

  describe('the Responses API', () => {
    const openai = (model: string) =>
      new OpenAIProvider(config({ provider: 'openai', model, baseUrl: base, maxTokens: 500 }));
    const hi: AIMessage[] = [{ role: 'user', content: 'Hi' }];
    const response = { output: [], usage: null };

    it.each(['gpt-5.4', 'gpt-5.10-mini', 'gpt-6-astra'])(
      'gets a request with tools for %s, which takes them only there',
      async (model) => {
        answers = [sse({ type: 'response.completed', response })];
        const request: AIRequest = { messages: hi, tools: [TOOL], stream: false };
        const answer = await openai(model).chat({ ...request, reasoningEffort: 'high' });
        expect(sent[0]).toMatchObject({
          model,
          stream: true,
          store: false,
          max_output_tokens: 500,
          reasoning: { effort: 'high' },
          input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }],
          tools: [{ type: 'function', name: 'read', strict: false }],
        });
        expect(sent[0]).not.toHaveProperty('temperature');
        expect(answer).toMatchObject({ stopReason: 'end_turn', provider: 'openai', model });
      }
    );

    it('is left alone where Chat Completions will do', async () => {
      answers = [sse(chunk({}, 'stop'))];
      for await (const _ of openai('gpt-6-astra').chatStream({ messages: hi, stream: true }));
      expect(sent[0]).toHaveProperty('messages');
    });

    it('does not pass an answer that failed or broke off for a whole one', async () => {
      const error = { code: 'rate_limit_exceeded', message: 'Slow down' };
      answers = [
        sse({ type: 'response.failed', response: { error } }),
        sse({ type: 'response.output_text.delta', delta: 'Hel' }),
      ];
      await expect(stream(openai('gpt-6-astra'), hi)).rejects.toThrow(/rate limit/i);
      await expect(stream(openai('gpt-6-astra'), hi)).rejects.toThrow('unavailable');
    });

    it('does not give the reasoning of one model to another', async () => {
      const item = { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{}' };
      const output = [{ type: 'reasoning', encrypted_content: 'secret' }, item];
      answers = [
        sse({ type: 'response.completed', response: { ...response, output } }),
        sse({ type: 'response.completed', response }),
      ];
      const done = (await stream(openai('gpt-6-astra'), hi)).at(-1) as { toolCalls: ToolCall[] };
      const { toolCalls } = done;
      await stream(openai('gpt-6.1-sol'), [...hi, { role: 'assistant', toolCalls }]);
      expect(sent[1].input.slice(1)).toEqual([item]);
    });
  });

  it('turns the thinking of DeepSeek off for a request with tools', async () => {
    vi.stubEnv('DEEPSEEK_BASE_URL', base);
    answers = [twoCalls, sse(chunk({ content: 'Done' }), chunk({}, 'stop'))];
    const { calls } = await round(
      new DeepSeekProvider(
        config({ provider: 'deepseek', model: 'deepseek-v4-pro', baseUrl: base })
      )
    );
    expect(calls).toMatchObject(BOTH);
    expect(sent).toMatchObject([
      { thinking: { type: 'disabled' } },
      { thinking: { type: 'disabled' } },
    ]);
  });
});

describe('Gemini', () => {
  const parts = (parts: object[], finishReason?: string) => ({
    candidates: [{ content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) }],
    usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 },
  });
  const gemini = (model = 'gemini-3-flash') =>
    new GeminiProvider(config({ provider: 'gemini', model }));

  beforeEach(() => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (url: URL | string, init: RequestInit) =>
      realFetch(String(url).replace('https://generativelanguage.googleapis.com', base), init)
    );
  });

  it('gets the full schema, and has its calls run and answered together', async () => {
    const event = (e: object) => `data: ${JSON.stringify(e)}\r\n\r\n`;
    answers = [
      event(
        parts([{ functionCall: { name: 'read', args: { path: '/a' } }, thoughtSignature: 'sig-a' }])
      ) + event(parts([{ functionCall: { name: 'read', args: { path: '/b' } } }], 'STOP')),
      event(parts([{ text: 'Done' }], 'STOP')),
    ];
    const { done, calls } = await round(gemini());

    expect(sent[0].tools[0].functionDeclarations[0]).toEqual({
      name: 'read',
      description: 'Reads',
      parametersJsonSchema: TOOL.parameters,
    });
    expect(calls).toMatchObject(BOTH);
    expect(calls[0]!.id).not.toBe(calls[1]!.id);
    expect(done).toMatchObject({ stopReason: 'tool_use' });
    expect(sent[1].contents.slice(1)).toEqual([
      {
        role: 'model',
        parts: [
          { functionCall: { name: 'read', args: { path: '/a' } }, thoughtSignature: 'sig-a' },
          { functionCall: { name: 'read', args: { path: '/b' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'read', response: { output: 'result 0' } } },
          { functionResponse: { name: 'read', response: { error: 'result 1' } } },
        ],
      },
    ]);
  });

  it('takes over a tool round that another model began', async () => {
    answers = [`data: ${JSON.stringify(parts([{ text: 'Done' }], 'STOP'))}\r\n\r\n`];
    await stream(gemini(), [
      { role: 'user', content: 'Read' },
      { role: 'assistant', toolCalls: [{ id: 'c1', name: 'read', arguments: {} }] },
      { role: 'tool', toolResult: { toolCallId: 'c1', content: 'text', isError: false } },
    ]);
    expect(sent[0].contents[1].parts[0].thoughtSignature).toBe('skip_thought_signature_validator');
  });
});

describe('Ollama', () => {
  it('has its calls run, and gets each result under the name of the tool', async () => {
    const line = (message: object, more: object = { done: false }) =>
      `${JSON.stringify({ model: 'm', message, ...more })}\n`;
    const call = (path: string) => ({ function: { name: 'read', arguments: { path } } });
    answers = [
      line({ role: 'assistant', content: '', tool_calls: [call('/a'), call('/b')] }) +
        line({ role: 'assistant', content: '' }, { done: true, prompt_eval_count: 7 }),
      line({ role: 'assistant', content: 'Done' }, { done: true }),
    ];
    const { done, calls } = await round(
      new OllamaProvider(config({ provider: 'ollama', model: 'llama3', baseUrl: base }))
    );

    expect(calls).toMatchObject(BOTH);
    expect(calls[0]!.id).not.toBe(calls[1]!.id);
    expect(done).toMatchObject({ stopReason: 'tool_use' });
    expect(sent[1].messages.slice(2)).toEqual([
      { role: 'tool', tool_name: 'read', content: 'result 0' },
      { role: 'tool', tool_name: 'read', content: 'result 1' },
    ]);
  });
});

describe('Anthropic', () => {
  it('gets the results of calls made together in one message', async () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', base);
    const event = (type: string, data: object) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const start = event('message_start', {
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'm',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 7, output_tokens: 1 },
      },
    });
    const use = (index: number, id: string, path: string) =>
      event('content_block_start', {
        index,
        content_block: { type: 'tool_use', id, name: 'read', input: {} },
      }) +
      event('content_block_delta', {
        index,
        delta: { type: 'input_json_delta', partial_json: `{"path":"${path}"}` },
      }) +
      event('content_block_stop', { index });
    const stop = (stop_reason: string) =>
      event('message_delta', { delta: { stop_reason }, usage: { output_tokens: 3 } }) +
      event('message_stop', {});
    answers = [
      start + use(0, 't1', '/a') + use(1, 't2', '/b') + stop('tool_use'),
      start + stop('end_turn'),
    ];
    const { calls } = await round(new AnthropicProvider(config({ model: 'claude-opus-5-6' })));

    expect(calls).toMatchObject(BOTH);
    expect(sent[1].messages.slice(2)).toEqual([
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'result 0', is_error: false },
          { type: 'tool_result', tool_use_id: 't2', content: 'result 1', is_error: true },
        ],
      },
    ]);
  });
});
