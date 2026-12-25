// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { storedPosition, useChatStream } from './useChat';
import type { ChatMessage, ConversationDetail } from '../types';

vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  createConversation: vi.fn().mockResolvedValue({ id: 'conv-1' }),
  fetchConversation: vi.fn().mockResolvedValue({
    messageCount: 2,
    messages: [
      { role: 'user', content: 'Hi', createdAt: 1000 },
      { role: 'assistant', content: 'Hello', createdAt: 1001 },
    ],
  }),
}));

import * as api from '../api/client';

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return React.createElement(QueryClientProvider, { client: queryClient }, children);
  };
}

describe('useChatStream', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return initial state', () => {
    const { result } = renderHook(() => useChatStream(), { wrapper: createWrapper() });

    expect(result.current.messages).toEqual([]);
    expect(result.current.isPending).toBe(false);
    expect(result.current.conversationId).toBeNull();
    expect(result.current.streamingThinking).toBe('');
    expect(result.current.streamingContent).toBe('');
    expect(result.current.activeToolCalls).toEqual([]);
  });

  it('should clear messages', () => {
    const { result } = renderHook(() => useChatStream(), { wrapper: createWrapper() });

    act(() => {
      result.current.clearMessages();
    });

    expect(result.current.messages).toEqual([]);
    expect(result.current.streamingThinking).toBe('');
    expect(result.current.streamingContent).toBe('');
    expect(result.current.activeToolCalls).toEqual([]);
  });

  it('should not send empty message', async () => {
    const { result } = renderHook(() => useChatStream(), { wrapper: createWrapper() });

    await act(async () => {
      result.current.sendMessage('   ');
    });

    expect(result.current.messages).toEqual([]);
  });

  it('should load existing conversation', async () => {
    const { result } = renderHook(() => useChatStream({ conversationId: 'existing-1' }), {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(result.current.isLoadingConversation).toBe(false);
    });

    expect(api.fetchConversation).toHaveBeenCalledWith('existing-1');
  });

  it('shows what the server says when it refuses a message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ error: 'message is required' }, { status: 400 }))
    );
    const { result } = renderHook(() => useChatStream(), { wrapper: createWrapper() });
    await act(async () => {
      await result.current.sendMessage('Hello');
    });
    expect(result.current.isPending).toBe(false);
    expect(result.current.messages).toMatchObject([
      { role: 'user', content: 'Hello', failed: true },
      { role: 'assistant', content: 'Error: message is required', isError: true },
    ]);
    vi.unstubAllGlobals();
  });
});

describe('storedPosition', () => {
  const user = (content: string, more: Partial<ChatMessage> = {}): ChatMessage => ({
    role: 'user',
    content,
    timestamp: 0,
    ...more,
  });
  const reply = (content: string, more: Partial<ChatMessage> = {}): ChatMessage => ({
    ...user(content, more),
    role: 'assistant',
  });
  const failure = reply('Error: overloaded', { isError: true });
  const stored = (notLoaded: number, ...messages: ChatMessage[]) =>
    ({ messageCount: notLoaded + messages.length, messages }) as unknown as ConversationDetail;

  it('counts the stored messages that were not loaded', () => {
    const shown = [reply('a', { position: 200 }), user('b'), reply('c')];
    expect(storedPosition(shown, 2, stored(200, ...shown))).toBe(202);
    // Two more rows, and a page of as many as before
    expect(storedPosition(shown, 1, stored(201, user('b'), reply('c')))).toBe(201);
  });

  it('does not count failures, broken-off replies and questions that were not stored', () => {
    const shown = [
      user('a'),
      reply('b'),
      user('again', { failed: true }),
      failure,
      user('c', { failed: true }),
      reply('par', { incomplete: true }),
      failure,
      user('again'),
      reply('d'),
    ];
    const rows = stored(0, user('a'), reply('b'), user('c'), user('again'), reply('d'));
    const positions = shown.map((_, i) => storedPosition(shown, i, rows));
    expect(positions).toEqual([0, 1, 1, 1, 2, 2, 2, 3, 4]);
  });

  it('is -1 when nothing up to there is stored', () => {
    expect(storedPosition([user('a', { failed: true }), failure], 1, stored(0))).toBe(-1);
  });
});

describe('useChatStream with several conversations', () => {
  const chat = (...contents: string[]) => ({
    messageCount: contents.length,
    messages: contents.map((content, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content,
      createdAt: i,
    })),
  });

  /** The bodies of the chat requests, and the replies to them, sent event by event. */
  function stubChatServer() {
    const requests: { conversationId?: string; history: { content: string }[] }[] = [];
    const replies: ((event: Record<string, unknown>) => Promise<void>)[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) => {
        requests.push(JSON.parse(init.body as string));
        let send!: (event: Record<string, unknown>) => void;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            send = (event) => {
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
              if (['done', 'error', 'closed'].includes(event.type as string)) controller.close();
            };
          },
        });
        replies.push((event) =>
          act(async () => {
            send(event);
            await new Promise((r) => setTimeout(r, 5));
          })
        );
        return Promise.resolve(new Response(body));
      })
    );
    return { requests, replies };
  }

  function open(conversationId: string | null) {
    return renderHook((id: string | null) => useChatStream({ conversationId: id }), {
      initialProps: conversationId,
      wrapper: createWrapper(),
    });
  }

  type Chat = ReturnType<typeof open>['result'];
  const shown = (result: Chat) => result.current.messages.map((m) => m.content);
  const send = (result: Chat, text: string) =>
    act(async () => {
      void result.current.sendMessage(text);
      await new Promise((r) => setTimeout(r, 5));
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.fetchConversation).mockImplementation((id) =>
      Promise.resolve(chat(`question in ${id}`, `answer in ${id}`) as never)
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not show the reply of one conversation in another', async () => {
    const { requests, replies } = stubChatServer();
    const { result, rerender } = open('A');
    await waitFor(() => {
      expect(shown(result)).toEqual(['question in A', 'answer in A']);
    });
    await send(result, 'more about A');
    await replies[0]({ type: 'content_delta', content: 'Part' });
    expect(result.current.streamingContent).toBe('Part');

    rerender('B');
    await waitFor(() => {
      expect(shown(result)).toEqual(['question in B', 'answer in B']);
    });
    expect(result.current.isPending).toBe(false);
    expect(result.current.streamingContent).toBe('');

    await send(result, 'more about B');
    await replies[0]({ type: 'content_delta', content: 'ial' });
    await replies[0]({ type: 'done', content: 'Partial' });
    expect(result.current.streamingContent).toBe('');
    expect(result.current.isPending).toBe(true);
    expect(shown(result)).toEqual(['question in B', 'answer in B', 'more about B']);
    expect(requests[1].conversationId).toBe('B');
    expect(requests[1].history.map((m) => m.content)).toEqual(['question in B', 'answer in B']);
  });

  it('shows a reply that finished after the user came back to its conversation', async () => {
    const { replies } = stubChatServer();
    const { result, rerender } = open('A');
    await waitFor(() => {
      expect(result.current.messages).toHaveLength(2);
    });
    await send(result, 'more about A');
    rerender('B');
    rerender('A');
    await waitFor(() => {
      expect(result.current.messages).toHaveLength(2);
    });

    vi.mocked(api.fetchConversation).mockResolvedValue(
      chat('question in A', 'answer in A', 'more about A', 'reply') as never
    );
    await replies[0]({ type: 'done', content: 'reply' });
    expect(shown(result)).toEqual(['question in A', 'answer in A', 'more about A', 'reply']);
  });

  it('ignores the late answer for a conversation that was left', async () => {
    let answerA!: (detail: never) => void;
    vi.mocked(api.fetchConversation).mockImplementation((id) =>
      id === 'A'
        ? new Promise((resolve) => (answerA = resolve))
        : Promise.resolve(chat('question in B') as never)
    );
    const { result, rerender } = open('A');
    rerender('B');
    await waitFor(() => {
      expect(shown(result)).toEqual(['question in B']);
    });
    await act(async () => {
      answerA(chat('question in A') as never);
    });
    expect(shown(result)).toEqual(['question in B']);
  });

  it('ignores an earlier answer for the same conversation', async () => {
    const answers: ((detail: never) => void)[] = [];
    vi.mocked(api.fetchConversation).mockImplementation(
      () => new Promise((resolve) => answers.push(resolve))
    );
    const { result, rerender } = open('A');
    rerender('B');
    rerender('A');
    await act(async () => {
      answers[2](chat('question in A', 'answer in A') as never);
    });
    await act(async () => {
      answers[0](chat('question in A') as never);
    });
    expect(shown(result)).toEqual(['question in A', 'answer in A']);
  });

  it('loads a conversation created in this session when it is selected again', async () => {
    const { replies } = stubChatServer();
    vi.mocked(api.createConversation).mockResolvedValue({ id: 'new' } as never);
    const { result, rerender } = open(null);
    await send(result, 'hello');
    await replies[0]({ type: 'done', content: 'hi' });
    rerender('new');
    expect(shown(result)).toEqual(['hello', 'hi']);

    rerender('B');
    await waitFor(() => {
      expect(shown(result)).toEqual(['question in B', 'answer in B']);
    });
    rerender('new');
    await waitFor(() => {
      expect(shown(result)).toEqual(['question in new', 'answer in new']);
    });
  });

  it('starts empty after New Chat, whatever is still running', async () => {
    const { requests, replies } = stubChatServer();
    vi.mocked(api.createConversation)
      .mockResolvedValueOnce({ id: 'first' } as never)
      .mockResolvedValueOnce({ id: 'second' } as never);
    const { result } = open(null);
    await send(result, 'one');
    act(() => {
      result.current.clearMessages();
    });
    expect(result.current.isPending).toBe(false);
    await send(result, 'two');
    await replies[0]({ type: 'done', content: 'reply to one' });
    await replies[1]({ type: 'done', content: 'reply to two' });

    expect(shown(result)).toEqual(['two', 'reply to two']);
    expect(result.current.conversationId).toBe('second');
    expect(requests.map((r) => r.conversationId)).toEqual(['first', 'second']);
    expect(requests[1].history).toEqual([]);
  });

  it('renews an expired session and sends the message once', async () => {
    api.setAuthTokens('expired', 'refresh');
    const sent: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init: RequestInit) => {
        if (url === '/api/v1/auth/refresh') {
          return Promise.resolve(Response.json({ accessToken: 'fresh', refreshToken: 'r2' }));
        }
        const { Authorization } = init.headers as Record<string, string>;
        if (Authorization !== 'Bearer fresh') {
          return Promise.resolve(Response.json({ error: 'expired' }, { status: 401 }));
        }
        sent.push(JSON.parse(init.body as string).message);
        return Promise.resolve(
          new Response(`data: ${JSON.stringify({ type: 'done', content: 'hi' })}\n\n`)
        );
      })
    );
    const { result } = open('A');
    await waitFor(() => {
      expect(result.current.messages).toHaveLength(2);
    });
    await send(result, 'hello');
    await waitFor(() => {
      expect(shown(result).slice(2)).toEqual(['hello', 'hi']);
    });
    expect(sent).toEqual(['hello']);
    api.clearAuthTokens();
  });

  it('keeps what had arrived when the reply fails, and does not tell the model of the failure', async () => {
    const { requests, replies } = stubChatServer();
    const { result } = open('A');
    await waitFor(() => {
      expect(result.current.messages).toHaveLength(2);
    });
    await send(result, 'tell me');
    await replies[0]({ type: 'content_delta', content: 'Once upon' });
    await replies[0]({
      type: 'error',
      message: 'anthropic: overloaded',
      content: 'Once upon a',
      incomplete: true,
    });
    expect(result.current.isPending).toBe(false);
    expect(result.current.messages.slice(2)).toMatchObject([
      { role: 'user', content: 'tell me', failed: true },
      { role: 'assistant', content: 'Once upon a', incomplete: true },
      { role: 'assistant', content: 'Error: anthropic: overloaded', isError: true },
    ]);

    await send(result, 'go on');
    expect(requests[1].history.map((m) => m.content)).toEqual([
      'question in A',
      'answer in A',
      'tell me',
      'Once upon a',
    ]);
  });

  it('says so when the connection closes before the reply is complete', async () => {
    const { replies } = stubChatServer();
    const { result } = open('A');
    await waitFor(() => {
      expect(result.current.messages).toHaveLength(2);
    });
    await send(result, 'tell me');
    await replies[0]({ type: 'content_delta', content: 'Once' });
    await replies[0]({ type: 'closed' });
    expect(shown(result).slice(3)).toEqual([
      'Once',
      'Error: the connection closed before the reply was complete',
    ]);
  });

  it('goes on from other messages than those shown', async () => {
    const { requests, replies } = stubChatServer();
    const { result, rerender } = open('A');
    await waitFor(() => {
      expect(result.current.messages).toHaveLength(2);
    });
    const [first] = result.current.messages;
    await act(async () => {
      void result.current.sendMessage('other', { conversationId: 'branch', messages: [first] });
      await new Promise((r) => setTimeout(r, 5));
    });
    rerender('branch');
    await replies[0]({ type: 'done', content: 'reply' });
    expect(shown(result)).toEqual(['question in A', 'other', 'reply']);
    expect(requests[0]).toMatchObject({
      conversationId: 'branch',
      history: [{ role: 'user', content: 'question in A' }],
    });
    expect(api.fetchConversation).toHaveBeenCalledTimes(1);
  });

  it('sends the options under the names the server reads', async () => {
    const { requests } = stubChatServer();
    const options = { memoryEnabled: false, strategyId: 'cot', editorContent: '$ make: error 2' };
    const { result } = renderHook(() => useChatStream(options), { wrapper: createWrapper() });
    await send(result, 'why?');
    expect(requests).toMatchObject([options]);
  });

  it('knows the places of messages in a conversation that was loaded in part', async () => {
    vi.mocked(api.fetchConversation).mockResolvedValue({
      ...chat('question', 'answer'),
      messageCount: 1200,
    } as never);
    const { result } = open('A');
    await waitFor(() => {
      expect(result.current.messages.map((m) => m.position)).toEqual([1198, 1199]);
    });
  });

  it('reports a conversation that does not exist any more', async () => {
    const onConversationMissing = vi.fn();
    vi.mocked(api.fetchConversation).mockRejectedValue(
      Object.assign(new Error('Conversation not found'), { status: 404 })
    );
    const { result } = renderHook(
      () => useChatStream({ conversationId: 'gone', onConversationMissing }),
      { wrapper: createWrapper() }
    );
    await waitFor(() => {
      expect(onConversationMissing).toHaveBeenCalledTimes(1);
    });
    expect(result.current.messages).toEqual([]);
    expect(result.current.conversationId).toBeNull();
    expect(result.current.isLoadingConversation).toBe(false);
  });

  it('says so when a conversation cannot be loaded', async () => {
    vi.mocked(api.fetchConversation).mockRejectedValue(new Error('HTTP 500'));
    const { result } = open('A');
    await waitFor(() => {
      expect(shown(result)).toEqual(['Error: this conversation could not be loaded: HTTP 500']);
    });
    expect(result.current.isLoadingConversation).toBe(false);
  });
});
