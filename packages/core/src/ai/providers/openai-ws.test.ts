/**
 * OpenAIWsProvider against a local WebSocket server that speaks the Responses API, and
 * that answers "By HTTP" to a Chat Completions request.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  ModelConfigSchema,
  type AIMessage,
  type AIRequest,
  type AIStreamChunk,
} from '@secureyeoman/shared';
import { OpenAIWsTransport } from '../transports/openai-ws-transport.js';
import { OpenAIWsProvider } from './openai-ws.js';

let http: Server;
let server: WebSocketServer;
let provider: OpenAIWsProvider;
let sent: any[];
let answers: object[][];

beforeEach(async () => {
  sent = [];
  answers = [];
  http = createServer((_req, res) => {
    const chunk = {
      id: 'h',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'gpt-4o',
      choices: [{ index: 0, delta: { content: 'By HTTP' }, finish_reason: 'stop' }],
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  server = new WebSocketServer({ server: http, path: '/v1/responses' });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  server.on('connection', (socket) => {
    socket.on('message', (data: Buffer) => {
      sent.push(JSON.parse(data.toString()));
      for (const event of answers.shift() ?? []) socket.send(JSON.stringify(event));
    });
  });
  const port = (http.address() as AddressInfo).port;
  provider = new OpenAIWsProvider({
    model: ModelConfigSchema.parse({
      provider: 'openai',
      model: 'gpt-4o',
      baseUrl: `http://127.0.0.1:${port}/v1`,
    }),
    apiKey: 'test-key',
    retryConfig: { maxRetries: 0 },
  });
});

afterEach(async () => {
  await provider.dispose();
  for (const client of server.clients) client.terminate();
  http.closeAllConnections();
  await new Promise((resolve) => http.close(resolve));
});

const user = (content: string): AIMessage => ({ role: 'user', content });
const request = (messages: AIMessage[]): AIRequest => ({
  messages,
  stream: true,
  tools: [
    {
      name: 'read',
      description: 'Reads',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  ],
});

const completed = (id: string, output: object[] = [], status = 'completed') => ({
  type: `response.${status}`,
  response: { id, status, output, usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } },
});
const textDelta = (delta: string) => ({ type: 'response.output_text.delta', delta });
const call = (call_id: string, args: string) => ({
  type: 'function_call',
  id: `fc_${call_id}`,
  call_id,
  name: 'read',
  arguments: args,
});

const textOf = (chunks: AIStreamChunk[]) =>
  chunks.map((c) => (c.type === 'content_delta' ? c.content : '')).join('');

async function stream(messages: AIMessage[]): Promise<AIStreamChunk[]> {
  const chunks: AIStreamChunk[] = [];
  for await (const chunk of provider.chatStream(request(messages))) chunks.push(chunk);
  return chunks;
}

describe('OpenAIWsProvider', () => {
  it('sends the fields of the Responses API, with optional arguments left optional', async () => {
    answers = [[textDelta('Hel'), textDelta('lo'), completed('r1')]];
    const chunks = await stream([{ role: 'system', content: 'Be kind' }, user('Hi')]);

    expect(sent[0]).toMatchObject({
      type: 'response.create',
      model: 'gpt-4o',
      store: false,
      input: [
        { role: 'system', content: [{ type: 'input_text', text: 'Be kind' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'Hi' }] },
      ],
      tools: [{ type: 'function', name: 'read', strict: false }],
    });
    expect(chunks.filter((c) => c.type === 'content_delta').map((c) => c.content)).toEqual([
      'Hel',
      'lo',
    ]);
    expect(chunks.at(-1)).toMatchObject({
      type: 'done',
      stopReason: 'end_turn',
      usage: { totalTokens: 10 },
    });
  });

  it('has the calls of the model run, and goes on from them with the results only', async () => {
    answers = [
      [completed('r1', [call('c1', '{"path":"/a"}'), call('c2', '')])],
      [textDelta('Done'), completed('r2')],
    ];
    const messages = [user('Read both')];
    const done = (await stream(messages)).at(-1);
    expect(done).toMatchObject({
      stopReason: 'tool_use',
      toolCalls: [
        { id: 'c1', name: 'read', arguments: { path: '/a' } },
        { id: 'c2', name: 'read', arguments: {} },
      ],
    });

    const toolCalls = done?.type === 'done' ? done.toolCalls : undefined;
    messages.push({ role: 'assistant', content: '', toolCalls });
    for (const { id } of toolCalls ?? []) {
      messages.push({ role: 'tool', toolResult: { toolCallId: id, content: id, isError: false } });
    }
    await stream(messages);
    expect(sent[1]).toMatchObject({
      previous_response_id: 'r1',
      input: [
        { type: 'function_call_output', call_id: 'c1', output: 'c1' },
        { type: 'function_call_output', call_id: 'c2', output: 'c2' },
      ],
    });
  });

  it('does not go on from the response of another conversation', async () => {
    answers = [
      [textDelta('A'), completed('r1')],
      [textDelta('B'), completed('r2')],
    ];
    await stream([user('My secret is 42')]);
    await stream([user('Hi'), { role: 'assistant', content: 'Hello' }, user('And now?')]);

    expect(sent[1]).not.toHaveProperty('previous_response_id');
    expect(sent[1].input).toHaveLength(3);
  });

  it('reads the same answer without streaming, once', async () => {
    answers = [[textDelta('Hel'), textDelta('lo'), completed('r1', [call('c1', '{"path":"/a"}')])]];
    const response = await provider.chat({ ...request([user('Hi')]), stream: false });
    expect(response).toMatchObject({
      content: 'Hello',
      stopReason: 'tool_use',
      toolCalls: [{ id: 'c1', arguments: { path: '/a' } }],
      usage: { totalTokens: 10 },
    });
  });

  it('reports an answer that was cut at the limit', async () => {
    answers = [[textDelta('Hel'), completed('r1', [], 'incomplete')]];
    expect((await stream([user('Hi')])).at(-1)).toMatchObject({ stopReason: 'max_tokens' });
  });

  it('keeps the rest of an answer that nobody reads out of the next one', async () => {
    answers = [
      [textDelta('Hel'), textDelta('lo')],
      [textDelta('New'), completed('r2')],
    ];
    for await (const chunk of provider.chatStream(request([user('Hi')]))) {
      if (chunk.type === 'content_delta') break;
    }
    const [abandoned] = server.clients;
    const next = stream([user('Again')]);
    abandoned?.send(JSON.stringify(textDelta(' late')));
    expect((await next).filter((c) => c.type === 'content_delta')).toEqual([
      { type: 'content_delta', content: 'New' },
    ]);
  });

  it('answers two chats at once without mixing them up', async () => {
    answers = [[textDelta('Hel')]];
    const first = provider.chatStream(request([user('Hi')]));
    expect((await first.next()).value).toMatchObject({ content: 'Hel' });

    expect(textOf(await stream([user('Meanwhile')]))).toBe('By HTTP');
    expect(sent).toHaveLength(1);

    for (const socket of server.clients) {
      socket.send(JSON.stringify(textDelta('lo')));
      socket.send(JSON.stringify(completed('r1')));
    }
    const rest: AIStreamChunk[] = [];
    for await (const chunk of first) rest.push(chunk);
    expect(textOf(rest)).toBe('lo');
  });

  it('takes HTTP when the connection fails before the answer', async () => {
    answers = [[{ type: 'error', error: { code: 'server_error', message: 'x' } }]];
    expect(textOf(await stream([user('Hi')]))).toBe('By HTTP');
  });

  it('does not begin the answer again when the connection fails in the middle of it', async () => {
    answers = [
      [textDelta('Hel'), { type: 'error', error: { code: 'server_error', message: 'x' } }],
    ];
    const chunks: AIStreamChunk[] = [];
    await expect(async () => {
      for await (const chunk of provider.chatStream(request([user('Hi')]))) chunks.push(chunk);
    }).rejects.toThrow();
    expect(chunks).toEqual([{ type: 'content_delta', content: 'Hel' }]);
  });

  it('gives up a connection that has died without a word', async () => {
    const silent = new WebSocketServer({ port: 0, host: '127.0.0.1', autoPong: false });
    await new Promise((resolve) => silent.once('listening', resolve));
    const transport = new OpenAIWsTransport({
      apiKey: 'test-key',
      endpoint: `ws://127.0.0.1:${(silent.address() as AddressInfo).port}`,
      pingIntervalMs: 20,
      maxReconnectAttempts: 0,
    });
    const conn = await transport.acquire();
    const events = [];
    for await (const event of transport.send(conn, {})) events.push(event);
    expect(events).toEqual([]);
    expect(conn.state).toBe('closed');
    await transport.dispose();
    silent.close();
  });
});
