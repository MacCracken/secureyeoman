/**
 * AnthropicProvider against a local HTTP server, through the real SDK:
 * what is sent for each generation of models, and how its answers are read.
 */

import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ModelConfigSchema,
  type AIMessage,
  type AIRequest,
  type AIStreamChunk,
} from '@secureyeoman/shared';
import { AnthropicProvider } from './anthropic.js';
import { CostCalculator } from '../cost-calculator.js';
import { RateLimitError } from '../errors.js';

type Answer = (res: ServerResponse) => void;

let server: Server;
let sent: Record<string, unknown>[];
let answer: Answer;

const message = (over: Record<string, unknown> = {}) => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'm',
  content: [{ type: 'text', text: 'hi' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 3, output_tokens: 2 },
  ...over,
});

const json =
  (body: unknown, status = 200, headers: Record<string, string> = {}): Answer =>
  (res) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };

const sse =
  (events: ({ type: string } & Record<string, unknown>)[]): Answer =>
  (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  };

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d: Buffer) => (body += d.toString()));
    req.on('end', () => {
      sent.push(JSON.parse(body) as Record<string, unknown>);
      answer(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  sent = [];
  answer = json(message());
  vi.stubEnv('ANTHROPIC_BASE_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const provider = () =>
  new AnthropicProvider({
    model: ModelConfigSchema.parse({ temperature: 0.3 }),
    apiKey: 'test-key',
    retryConfig: { maxRetries: 0 },
  });

const request = (over: Partial<AIRequest>): AIRequest => ({
  messages: [{ role: 'user', content: 'Hello' }],
  stream: false,
  ...over,
});

async function streamed(req: AIRequest): Promise<AIStreamChunk[]> {
  const chunks: AIStreamChunk[] = [];
  for await (const chunk of provider().chatStream(req)) chunks.push(chunk);
  return chunks;
}

const OLDER = [
  'claude-sonnet-4-6',
  'claude-opus-4-6',
  'claude-haiku-4-5',
  'claude-haiku-4-5-20251001',
  'claude-opus-4-5-20251101',
  'claude-sonnet-4-20250514',
  'claude-3-haiku-20240307',
];

const CURRENT = [
  'claude-opus-5-6',
  'claude-sonnet-5-6',
  'claude-haiku-5-5',
  'claude-opus-4-7',
  'claude-opus-4-8',
  'claude-sonnet-5',
  'claude-fable-5-2',
  // Not released: a new id has to work without a change here
  'claude-haiku-6',
  'claude-something-else',
];

describe('request parameters', () => {
  it.each(OLDER)('sends the temperature and the thinking budget to %s', async (model) => {
    await provider().chat(request({ model }));
    expect(sent[0]).toMatchObject({ model, temperature: 0.3 });
    expect(sent[0]).not.toHaveProperty('thinking');

    await provider().chat(request({ model, thinkingBudgetTokens: 4096 }));
    expect(sent[1]).toMatchObject({
      temperature: 1,
      thinking: { type: 'enabled', budget_tokens: 4096 },
    });
  });

  it.each(CURRENT)('sends neither to %s, and asks for the thinking text', async (model) => {
    await provider().chat(request({ model, temperature: 0 }));
    expect(sent[0]).toHaveProperty('model', model);
    expect(sent[0]).not.toHaveProperty('temperature');
    expect(sent[0]).not.toHaveProperty('thinking');

    await provider().chat(request({ model, thinkingBudgetTokens: 4096 }));
    expect(sent[1]).not.toHaveProperty('temperature');
    expect(sent[1]).toHaveProperty('thinking', { type: 'adaptive', display: 'summarized' });
  });

  it('does the same when streaming', async () => {
    answer = sse([{ type: 'message_start', message: message({ content: [] }) }]);
    await streamed(request({ model: 'claude-opus-5-6', thinkingBudgetTokens: 4096 })).catch(
      () => undefined
    );
    await streamed(request({ model: 'claude-sonnet-4-6' })).catch(() => undefined);

    expect(sent[0]).not.toHaveProperty('temperature');
    expect(sent[0]).toHaveProperty('thinking', { type: 'adaptive', display: 'summarized' });
    expect(sent[1]).toHaveProperty('temperature', 0.3);
  });
});

describe('refusals', () => {
  const stop_details = { type: 'refusal', category: 'cyber', explanation: 'Not allowed here.' };

  it('reports a refused answer as refused, with the reason', async () => {
    answer = json(message({ content: [], stop_reason: 'refusal', stop_details }));
    const response = await provider().chat(request({}));
    expect(response).toMatchObject({
      stopReason: 'refusal',
      refusalReason: 'Not allowed here.',
      content: '',
    });
  });

  it('does without the details', async () => {
    answer = json(message({ content: [], stop_reason: 'refusal', stop_details: null }));
    const response = await provider().chat(request({}));
    expect(response.stopReason).toBe('refusal');
    expect(response.refusalReason).toBeUndefined();
  });

  it('reports a refusal in the middle of a stream', async () => {
    answer = sse([
      { type: 'message_start', message: message({ content: [], stop_reason: null }) },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Well' } },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'refusal', stop_sequence: null, stop_details },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ]);
    const chunks = await streamed(request({}));
    expect(chunks[0]).toEqual({ type: 'content_delta', content: 'Well' });
    expect(chunks.at(-1)).toMatchObject({
      type: 'done',
      stopReason: 'refusal',
      refusalReason: 'Not allowed here.',
    });
  });
});

describe('thinking blocks in a tool turn', () => {
  const TURN = [
    { type: 'thinking', thinking: 'First the weather.', signature: 'sig-1' },
    { type: 'redacted_thinking', data: 'ENCRYPTED' },
    { type: 'text', text: 'One moment.' },
    { type: 'tool_use', id: 'tool_1', name: 'weather', input: { city: 'Paris' } },
  ];

  // What the chat loops do with an answer that calls a tool
  const next = (turn: Pick<AIMessage, 'content' | 'toolCalls' | 'thinkingBlocks'>) =>
    provider().chat(
      request({
        messages: [
          { role: 'user', content: 'Hello' },
          { role: 'assistant', ...turn },
          { role: 'tool', toolResult: { toolCallId: 'tool_1', content: 'sunny' } },
        ],
      })
    );

  it('go back complete and in order, redacted ones included', async () => {
    answer = json(message({ content: TURN, stop_reason: 'tool_use' }));
    const response = await provider().chat(request({}));
    expect(response.thinkingContent).toBe('First the weather.');

    await next(response);
    expect((sent[1]!.messages as unknown[])[1]).toEqual({ role: 'assistant', content: TURN });
  });

  it('go back complete and in order after a stream', async () => {
    answer = sse([
      { type: 'message_start', message: message({ content: [], stop_reason: null }) },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'First the weather.' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'signature_delta', signature: 'sig-1' },
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: TURN[1] },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      {
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'text_delta', text: 'One moment.' },
      },
      { type: 'content_block_stop', index: 2 },
      { type: 'content_block_start', index: 3, content_block: { ...TURN[3], input: {} } },
      {
        type: 'content_block_delta',
        index: 3,
        delta: { type: 'input_json_delta', partial_json: '{"city":"Paris"}' },
      },
      { type: 'content_block_stop', index: 3 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 9 },
      },
      { type: 'message_stop' },
    ]);
    const done = (await streamed(request({}))).at(-1);
    if (done?.type !== 'done') throw new Error('the stream did not end');

    answer = json(message());
    await next({
      content: 'One moment.',
      toolCalls: done.toolCalls,
      thinkingBlocks: done.thinkingBlocks,
    });
    expect((sent[1]!.messages as unknown[])[1]).toEqual({ role: 'assistant', content: TURN });
  });
});

describe('usage', () => {
  it('counts the cached part of the prompt, which decides the price of a long one', async () => {
    answer = json(
      message({
        usage: {
          input_tokens: 1_000,
          cache_read_input_tokens: 90_000,
          cache_creation_input_tokens: 19_000,
          output_tokens: 100,
        },
      })
    );
    const { usage } = await provider().chat(request({ model: 'claude-haiku-5-5' }));
    expect(usage).toMatchObject({
      inputTokens: 110_000,
      cachedTokens: 90_000,
      cacheWriteTokens: 19_000,
      totalTokens: 110_100,
    });

    // More than 100,000 tokens: $0.50 in, $0.625 written to the cache, $0.05 read
    // from it and $2.50 out per million
    expect(new CostCalculator().calculate('anthropic', 'claude-haiku-5-5', usage)).toBeCloseTo(
      0.0005 + 0.011875 + 0.0045 + 0.00025,
      8
    );
  });
});

describe('rate limits', () => {
  // x-should-retry keeps the SDK from waiting for its own retries
  const limited = (headers: Record<string, string>) =>
    json({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, 429, {
      'x-should-retry': 'false',
      ...headers,
    });

  it('takes the waiting time from the retry-after header', async () => {
    answer = limited({ 'retry-after': '17' });
    const error = await provider()
      .chat(request({}))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect((error as RateLimitError).retryAfter).toBe(17);
  });

  it.each([{}, { 'retry-after': 'Fri, 25 Dec 2026 10:00:00 GMT' }])(
    'leaves the waiting time open for %o',
    async (headers) => {
      answer = limited(headers as Record<string, string>);
      const error = await provider()
        .chat(request({}))
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RateLimitError);
      expect((error as RateLimitError).retryAfter).toBeUndefined();
    }
  );
});
