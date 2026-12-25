import { useState, useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { createConversation, fetchConversation, authorizedFetch } from '../api/client';
import type { ChatMessage, ConversationDetail, CreationEvent, ToolCallRecord } from '../types';

/**
 * Place among the stored messages of the last of `messages` up to `index` that the server has,
 * or -1. What is shown is not what is stored: a long conversation is loaded in part, and a
 * failure, the start of its reply and sometimes its question are only shown.
 */
export function storedPosition(
  messages: ChatMessage[],
  index: number,
  stored: ConversationDetail
): number {
  const notLoaded = stored.messageCount - stored.messages.length;
  let next = 0;
  for (const message of messages.slice(0, index + 1)) {
    if (message.position !== undefined) {
      next = message.position + 1;
      continue;
    }
    if (message.isError || message.incomplete) continue;
    const row = Math.max(next - notLoaded, 0);
    const isStoredAt = (i: number) =>
      stored.messages[i]?.role === message.role && stored.messages[i].content === message.content;
    // A question that failed is only the very next row; a later one like it is another question.
    const found = message.failed
      ? isStoredAt(row)
        ? row
        : -1
      : stored.messages.findIndex((_, i) => i >= row && isStoredAt(i));
    if (found >= 0) next = notLoaded + found + 1;
  }
  return next - 1;
}

/** The server's own message for a request that it refused. */
async function refusal(res: Response): Promise<Error> {
  const body = (await res.json().catch(() => null)) as {
    message?: string;
    error?: string;
  } | null;
  return new Error(body?.message || body?.error || `HTTP ${res.status}`);
}

// ── useChatStream ──────────────────────────────────────────────────────────────

export interface ActiveToolCall {
  toolName: string;
  label: string;
  serverName?: string;
  isMcp: boolean;
}

export interface UseChatStreamOptions {
  personalityId?: string | null;
  strategyId?: string | null;
  conversationId?: string | null;
  memoryEnabled?: boolean;
  editorContent?: string;
  /** The conversation to load does not exist any more. */
  onConversationMissing?: () => void;
}

/** What a message goes on from, when that is not all that is shown. */
export interface ChatBase {
  conversationId: string | null;
  messages: ChatMessage[];
}

export interface UseChatStreamReturn {
  messages: ChatMessage[];
  sendMessage: (text: string, base?: ChatBase) => void | Promise<void>;
  isPending: boolean;
  clearMessages: () => void;
  conversationId: string | null;
  isLoadingConversation: boolean;
  streamingThinking: string;
  streamingContent: string;
  activeToolCalls: ActiveToolCall[];
}

export function useChatStream(options?: UseChatStreamOptions): UseChatStreamReturn {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isPending, setIsPending] = useState(false);
  const [activeConversationId, setActiveConversationId] = useState(options?.conversationId ?? null);
  const [streamingThinking, setStreamingThinking] = useState('');
  const [streamingContent, setStreamingContent] = useState('');
  const [activeToolCalls, setActiveToolCalls] = useState<ActiveToolCall[]>([]);
  const [isLoadingConversation, setIsLoadingConversation] = useState(false);
  // The conversation the messages in state belong to (null: not created yet)
  const shownId = useRef<string | null>(null);
  // What the caller had selected for it. Still null when a message has just created shownId.
  const selectedId = useRef<string | null | undefined>(undefined);
  // The reply that is streaming into it. Dropped when the user moves on: the server still
  // completes and stores that reply, but it must not end up in what is shown next.
  const currentRun = useRef<symbol | null>(null);
  // The last request for messages. An earlier one may be answered later, with fewer of them.
  const currentLoad = useRef<symbol | null>(null);
  const queryClient = useQueryClient();
  // Keep a ref so handleSend always reads the latest options without stale closure
  const latestOptions = useRef(options);
  latestOptions.current = options;

  const show = useCallback((id: string | null) => {
    const load = Symbol();
    currentLoad.current = load;
    shownId.current = id;
    currentRun.current = null;
    setActiveConversationId(id);
    setMessages([]);
    setIsPending(false);
    setStreamingThinking('');
    setStreamingContent('');
    setActiveToolCalls([]);
    setIsLoadingConversation(id !== null);
    if (id === null) return;

    const showIfCurrent = (loaded: ChatMessage[]) => {
      if (currentLoad.current !== load) return;
      setMessages(loaded);
      setIsLoadingConversation(false);
    };
    fetchConversation(id).then(
      (detail) => {
        const notLoaded = detail.messageCount - detail.messages.length;
        showIfCurrent(
          detail.messages.map((m, i) => ({
            role: m.role,
            content: m.content,
            timestamp: m.createdAt,
            position: notLoaded + i,
            model: m.model ?? undefined,
            provider: m.provider ?? undefined,
            tokensUsed: m.tokensUsed ?? undefined,
            brainContext: m.brainContext ?? undefined,
            creationEvents: m.creationEvents ?? undefined,
            thinkingContent: m.thinkingContent ?? undefined,
            toolCalls: m.toolCalls ?? undefined,
          }))
        );
      },
      (err: unknown) => {
        const onMissing = latestOptions.current?.onConversationMissing;
        if (onMissing && (err as { status?: number } | null)?.status === 404) {
          if (currentLoad.current !== load) return;
          shownId.current = null;
          setActiveConversationId(null);
          setIsLoadingConversation(false);
          onMissing();
          return;
        }
        showIfCurrent([
          {
            role: 'assistant',
            isError: true,
            content: `Error: this conversation could not be loaded: ${err instanceof Error ? err.message : String(err)}`,
            timestamp: Date.now(),
          },
        ]);
      }
    );
  }, []);

  // Load the conversation the caller selects
  useEffect(() => {
    const newId = options?.conversationId ?? null;
    // Its messages are already in state when the first message has just created it.
    if (newId !== shownId.current && newId !== selectedId.current) show(newId);
    selectedId.current = newId;
  }, [options?.conversationId, show]);

  const clearMessages = useCallback(() => {
    show(null);
  }, [show]);

  const sendMessage = useCallback(
    async (text: string, base?: ChatBase) => {
      const trimmed = text.trim();
      if (!trimmed || isPending) return;
      const before = base?.messages ?? messages;

      const run = Symbol();
      currentRun.current = run;
      const isCurrent = () => currentRun.current === run;

      const userMessage: ChatMessage = {
        role: 'user',
        content: trimmed,
        timestamp: Date.now(),
      };

      if (base) {
        currentLoad.current = Symbol();
        shownId.current = base.conversationId;
        selectedId.current = base.conversationId;
        setActiveConversationId(base.conversationId);
        setIsLoadingConversation(false);
        setMessages([...before, userMessage]);
      } else {
        setMessages((prev) => [...prev, userMessage]);
      }
      setIsPending(true);
      setStreamingThinking('');
      setStreamingContent('');
      setActiveToolCalls([]);

      // Auto-create conversation on first send
      let convId = base ? base.conversationId : activeConversationId;
      if (!convId) {
        try {
          const title = trimmed.length > 60 ? trimmed.slice(0, 57) + '...' : trimmed;
          const conv = await createConversation(title, options?.personalityId ?? undefined);
          convId = conv.id;
          if (isCurrent()) {
            shownId.current = convId;
            setActiveConversationId(convId);
          }
          queryClient.invalidateQueries({ queryKey: ['conversations'] }).catch(() => {});
        } catch {
          // Continue without persistence
        }
      }

      // Failures are shown among the messages, but nobody said them.
      const history = before
        .filter((m) => !m.isError)
        .map((m) => ({ role: m.role, content: m.content }));

      let contentAcc = '';
      let ended = false;
      const fail = (message: string, partial = contentAcc) => {
        ended = true;
        const timestamp = Date.now();
        setMessages((prev) => [
          ...prev.map((m) => (m === userMessage ? { ...m, failed: true } : m)),
          ...(partial
            ? [{ role: 'assistant' as const, content: partial, timestamp, incomplete: true }]
            : []),
          { role: 'assistant', content: `Error: ${message}`, timestamp, isError: true },
        ]);
      };

      try {
        const res = await authorizedFetch('/api/v1/chat/stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: trimmed,
            history,
            ...(latestOptions.current?.personalityId
              ? { personalityId: latestOptions.current.personalityId }
              : {}),
            ...(latestOptions.current?.strategyId
              ? { strategyId: latestOptions.current.strategyId }
              : {}),
            ...(convId ? { conversationId: convId } : {}),
            ...(latestOptions.current?.editorContent
              ? { editorContent: latestOptions.current.editorContent }
              : {}),
            memoryEnabled: latestOptions.current?.memoryEnabled ?? true,
            clientContext: {
              viewportHint:
                window.innerWidth < 768
                  ? 'mobile'
                  : window.innerWidth < 1024
                    ? 'tablet'
                    : 'desktop',
            },
          }),
        });

        if (!res.ok) throw await refusal(res);
        if (!res.body) throw new Error('No response body');

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let thinkingAcc = '';
        const completedToolCalls: ToolCallRecord[] = [];

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            const json = line.slice(6).trim();
            if (!json) continue;
            let event: Record<string, unknown>;
            try {
              event = JSON.parse(json);
            } catch (parseErr) {
              if (import.meta.env.DEV) {
                // eslint-disable-next-line no-console
                console.warn('[useChatStream] Failed to parse SSE event:', json, parseErr);
              }
              continue;
            }

            const type = event.type as string;

            if (!isCurrent()) {
              // Read on without showing it: a reader that stops would block the server's stream.
              if (type === 'done') {
                queryClient.invalidateQueries({ queryKey: ['conversations'] }).catch(() => {});
                // Back in this conversation, which was loaded without this reply
                if (convId && shownId.current === convId && !currentRun.current) show(convId);
              }
              continue;
            }

            if (type === 'thinking_delta') {
              thinkingAcc += event.thinking as string;
              setStreamingThinking(thinkingAcc);
            } else if (type === 'content_delta') {
              contentAcc += event.content as string;
              setStreamingContent(contentAcc);
            } else if (type === 'tool_start') {
              const tc: ToolCallRecord = {
                toolName: event.toolName as string,
                label: event.label as string,
                isMcp: false,
              };
              setActiveToolCalls((prev) => [...prev, tc]);
              completedToolCalls.push(tc);
            } else if (type === 'tool_result') {
              setActiveToolCalls((prev) =>
                prev.filter((t) => t.toolName !== (event.toolName as string))
              );
            } else if (type === 'mcp_tool_start') {
              const tc: ToolCallRecord = {
                toolName: event.toolName as string,
                label: event.toolName as string,
                serverName: event.serverName as string,
                isMcp: true,
              };
              setActiveToolCalls((prev) => [...prev, tc]);
              completedToolCalls.push(tc);
            } else if (type === 'mcp_tool_result') {
              setActiveToolCalls((prev) =>
                prev.filter((t) => t.toolName !== (event.toolName as string))
              );
            } else if (type === 'done') {
              ended = true;
              const doneEvent = event as {
                content: string;
                model: string;
                provider: string;
                tokensUsed?: number;
                thinkingContent?: string;
                creationEvents: CreationEvent[];
                brainContext?: ChatMessage['brainContext'];
              };
              setMessages((prev) => [
                ...prev,
                {
                  role: 'assistant',
                  content: doneEvent.content,
                  timestamp: Date.now(),
                  model: doneEvent.model,
                  provider: doneEvent.provider,
                  tokensUsed: doneEvent.tokensUsed,
                  thinkingContent: doneEvent.thinkingContent,
                  brainContext: doneEvent.brainContext,
                  creationEvents:
                    (doneEvent.creationEvents ?? []).length > 0
                      ? doneEvent.creationEvents
                      : undefined,
                  toolCalls: completedToolCalls.length > 0 ? [...completedToolCalls] : undefined,
                },
              ]);
              setStreamingThinking('');
              setStreamingContent('');
              setActiveToolCalls([]);
              queryClient.invalidateQueries({ queryKey: ['conversations'] }).catch(() => {});
            } else if (type === 'error') {
              // What had arrived comes along as `content`.
              fail(event.message as string, (event.content as string | undefined) || contentAcc);
            }
          }
        }
        if (isCurrent() && !ended) fail('the connection closed before the reply was complete');
      } catch (err: unknown) {
        if (isCurrent() && !ended) fail(err instanceof Error ? err.message : String(err));
      } finally {
        if (isCurrent()) {
          currentRun.current = null;
          setIsPending(false);
          setStreamingThinking('');
          setStreamingContent('');
          setActiveToolCalls([]);
        }
      }
    },
    [isPending, messages, activeConversationId, options?.personalityId, queryClient, show]
  );

  return {
    messages,
    sendMessage,
    isPending,
    clearMessages,
    conversationId: activeConversationId,
    isLoadingConversation,
    streamingThinking,
    streamingContent,
    activeToolCalls,
  };
}
