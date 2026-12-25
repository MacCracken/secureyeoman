/**
 * GroupChatPage — Unified Group Chat View (ADR 086)
 *
 * Two-pane layout:
 * 1. Channel list — all (integrationId, chatId) pairs with last-message preview
 * 2. Message thread — paginated messages for the selected channel, with a reply box when the
 *    server can send to its platform
 *
 * Answers that the assistant may not send by itself (integration access "draft" or "suggest")
 * wait here for the user, in their channel or all together while no channel is selected.
 */

import { useState, useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  MessageSquare,
  RefreshCw,
  ChevronLeft,
  Hash,
  Clock,
  User,
  Bot,
  Send,
  Loader2,
  X,
} from 'lucide-react';
import {
  discardGroupChatDraft,
  fetchAvailablePlatforms,
  fetchGroupChatChannels,
  fetchGroupChatDrafts,
  fetchGroupChatMessages,
  sendGroupChatDraft,
  sendGroupChatMessage,
  type GroupChatChannel,
  type GroupChatDraft,
  type GroupChatMessage,
} from '../api/client';
import { ErrorNote } from './common/ErrorNote';

const PLATFORM_ICONS: Record<string, string> = {
  telegram: '✈',
  discord: '🎮',
  slack: '🟪',
  whatsapp: '📱',
  signal: '🔒',
  teams: '🟦',
  gmail: '📧',
  email: '📨',
  github: '⚡',
  twitter: '🐦',
};

function platformIcon(platform: string): string {
  return PLATFORM_ICONS[platform.toLowerCase()] ?? '💬';
}

function timeAgo(ts: number | null): string {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

interface ChannelKey {
  integrationId: string;
  chatId: string;
}

export function GroupChatPage() {
  const [selected, setSelected] = useState<ChannelKey | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // ── Channel list ─────────────────────────────────────────────────────────
  const {
    data: channelsData,
    isLoading: channelsLoading,
    error: channelsError,
    refetch: refetchChannels,
  } = useQuery({
    queryKey: ['group-chat-channels'],
    queryFn: () => fetchGroupChatChannels({ limit: 100 }),
    refetchInterval: 15_000,
  });

  const channels = channelsData?.channels ?? [];

  // ── Answers that wait for the user ───────────────────────────────────────
  const { data: draftsData, error: draftsError } = useQuery({
    queryKey: ['group-chat-drafts'],
    queryFn: fetchGroupChatDrafts,
    refetchInterval: 15_000,
  });
  const drafts = draftsData?.drafts ?? [];
  const draftsOf = (key: ChannelKey) =>
    drafts.filter((d) => d.integrationId === key.integrationId && d.chatId === key.chatId);

  // ── Message thread ───────────────────────────────────────────────────────
  const {
    data: messagesData,
    isLoading: messagesLoading,
    error: messagesError,
  } = useQuery({
    queryKey: ['group-chat-messages', selected?.integrationId, selected?.chatId],
    queryFn: () =>
      selected
        ? fetchGroupChatMessages(selected.integrationId, selected.chatId, { limit: 50 })
        : Promise.resolve({ messages: [], total: 0 }),
    enabled: selected !== null,
    refetchInterval: 15_000,
  });

  const messages = (messagesData?.messages ?? []).slice().reverse(); // show oldest first

  // Auto-scroll to latest message
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const selectedChannel = selected
    ? channels.find(
        (c) => c.integrationId === selected.integrationId && c.chatId === selected.chatId
      )
    : null;

  return (
    <div className="flex h-full overflow-hidden bg-background">
      {/* ── Channel list pane ──────────────────────────────────────────── */}
      <div className="w-64 sm:w-72 shrink-0 border-r border-border flex flex-col">
        <div className="p-4 border-b border-border flex items-center justify-between">
          <div className="flex items-center gap-2">
            <MessageSquare className="w-5 h-5 text-primary" />
            <h2 className="font-semibold text-sm">Group Chat</h2>
          </div>
          <button
            onClick={() => void refetchChannels()}
            className="p-1 rounded-sm hover:bg-muted text-muted-foreground"
            aria-label="Refresh channels"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto overflow-x-hidden">
          {channelsLoading && (
            <div className="p-4 text-sm text-muted-foreground text-center">Loading channels…</div>
          )}
          {channelsError && (
            <p role="alert" className="p-4 text-sm text-destructive">
              The channels could not be loaded: {channelsError.message}
            </p>
          )}
          {!channelsLoading && !channelsError && channels.length === 0 && (
            <div className="p-4 space-y-3">
              <p className="text-sm font-medium text-foreground">No active conversations</p>
              <p className="text-xs text-muted-foreground leading-relaxed">
                Group Chat shows the messages stored for your integrations.
              </p>
              <p className="text-xs text-muted-foreground leading-relaxed">
                A conversation appears here once a message was received or sent through an
                integration.
              </p>
            </div>
          )}
          {channels.map((ch) => {
            const isActive =
              selected?.integrationId === ch.integrationId && selected?.chatId === ch.chatId;
            return (
              <button
                key={`${ch.integrationId}:${ch.chatId}`}
                onClick={() => {
                  setSelected({ integrationId: ch.integrationId, chatId: ch.chatId });
                }}
                className={`w-full text-left px-4 py-3 border-b border-border hover:bg-muted transition-colors ${
                  isActive ? 'bg-muted' : ''
                }`}
              >
                <div className="flex items-center gap-2 mb-1">
                  <span className="text-base">{platformIcon(ch.platform)}</span>
                  <span className="font-medium text-sm truncate flex-1">{ch.integrationName}</span>
                  {draftsOf(ch).length > 0 && (
                    <span className="text-xs text-primary" title="An answer waits for you">
                      draft
                    </span>
                  )}
                  {ch.unrepliedCount > 0 && (
                    <span className="text-xs bg-primary text-primary-foreground rounded-full px-1.5 py-0.5">
                      {ch.unrepliedCount}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                  <Hash className="w-3 h-3 shrink-0" />
                  <span className="truncate flex-1">{ch.chatId}</span>
                  <Clock className="w-3 h-3 shrink-0 ml-1" />
                  <span className="shrink-0">{timeAgo(ch.lastMessageAt)}</span>
                </div>
                {ch.lastMessageText && (
                  <p className="text-xs text-muted-foreground truncate mt-1">
                    {ch.lastMessageText}
                  </p>
                )}
                {ch.personalityName && (
                  <p className="text-xs text-primary truncate mt-0.5">🤖 {ch.personalityName}</p>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* ── Main content pane ──────────────────────────────────────────── */}
      {!selected && drafts.length > 0 ? (
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          <h3 className="font-semibold text-sm">Answers waiting for you</h3>
          {drafts.map((draft) => (
            <DraftCard key={draft.id} draft={draft} />
          ))}
        </div>
      ) : !selected ? (
        <div className="flex-1 flex items-center justify-center text-muted-foreground">
          <div className="text-center">
            <MessageSquare className="w-12 h-12 mx-auto mb-3 opacity-30" />
            <p className="text-sm">Select a conversation to view messages</p>
            <ErrorNote prefix="The waiting answers could not be loaded" error={draftsError} />
          </div>
        </div>
      ) : (
        <div className="flex-1 flex flex-col overflow-hidden">
          {/* Header */}
          <div className="p-4 border-b border-border flex items-center gap-3">
            <button
              onClick={() => {
                setSelected(null);
              }}
              className="md:hidden p-1 rounded-sm hover:bg-muted text-muted-foreground"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="text-base">{platformIcon(selectedChannel?.platform ?? '')}</span>
            <div className="flex-1 min-w-0">
              <p className="font-semibold text-sm truncate">
                {selectedChannel?.integrationName ?? selected.integrationId}
              </p>
              <p className="text-xs text-muted-foreground truncate">
                {selected.chatId}
                {selectedChannel?.personalityName && (
                  <span className="ml-2 text-primary">🤖 {selectedChannel.personalityName}</span>
                )}
              </p>
            </div>
            <span className="text-xs text-muted-foreground">
              {selectedChannel?.messageCount ?? 0} messages
            </span>
          </div>

          {/* Messages */}
          <div className="flex-1 overflow-y-auto overflow-x-hidden p-4 space-y-3">
            {messagesLoading && (
              <div className="text-sm text-muted-foreground text-center">Loading messages…</div>
            )}
            {messagesError && (
              <p role="alert" className="text-sm text-destructive text-center">
                The messages could not be loaded: {messagesError.message}
              </p>
            )}
            {!messagesLoading && !messagesError && messages.length === 0 && (
              <div className="text-sm text-muted-foreground text-center">No messages yet.</div>
            )}
            {messages.map((msg) => (
              <MessageBubble key={msg.id} message={msg} />
            ))}
            <div ref={messagesEndRef} />
          </div>

          {draftsOf(selected).length > 0 && (
            <div className="max-h-1/2 overflow-y-auto p-4 border-t border-border space-y-3">
              {draftsOf(selected).map((draft) => (
                <DraftCard key={draft.id} draft={draft} />
              ))}
            </div>
          )}

          {selectedChannel && (
            // Keyed, so that a text meant for one channel is never sent to another.
            <ReplyBox
              key={`${selected.integrationId}:${selected.chatId}`}
              channel={selectedChannel}
            />
          )}
        </div>
      )}
    </div>
  );
}

/** What the assistant wants to answer. Nothing leaves the server before the user sends it. */
function DraftCard({ draft }: { draft: GroupChatDraft }) {
  const queryClient = useQueryClient();
  const [text, setText] = useState(draft.text);

  const refresh = () => {
    for (const key of ['group-chat-drafts', 'group-chat-messages', 'group-chat-channels']) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  };
  const send = useMutation({
    mutationFn: () => sendGroupChatDraft(draft.id, text.trim()),
    onSettled: refresh,
  });
  const discard = useMutation({
    mutationFn: () => discardGroupChatDraft(draft.id),
    onSettled: refresh,
  });
  // Until the list without this draft arrives, it must not be sent again
  const busy = [send, discard].some((m) => m.isPending || m.isSuccess);

  return (
    <div className="rounded-lg border border-border p-3 space-y-2" data-testid="draft">
      <p className="text-xs text-muted-foreground">
        {platformIcon(draft.platform)} {draft.integrationName} ·{' '}
        {draft.personalityName ?? 'The assistant'}{' '}
        {draft.mode === 'suggest' ? 'suggests an answer' : 'wrote an answer'} to {draft.senderName}{' '}
        · {timeAgo(draft.createdAt)}
      </p>
      <blockquote className="border-l-2 border-border pl-2 text-sm text-muted-foreground whitespace-pre-wrap wrap-break-word line-clamp-4">
        {draft.question}
      </blockquote>
      <textarea
        value={text}
        onChange={(e) => {
          setText(e.target.value);
        }}
        readOnly={busy}
        rows={Math.min(10, Math.max(3, text.split('\n').length))}
        aria-label={`Answer to ${draft.senderName}`}
        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
      />
      <ErrorNote prefix="The answer was not sent" error={send.error} />
      <ErrorNote prefix="The answer was not discarded" error={discard.error} />
      <div className="flex gap-2">
        <button
          type="button"
          disabled={busy || !text.trim()}
          onClick={() => {
            send.mutate();
          }}
          className="btn btn-primary"
        >
          {send.isPending ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <Send className="w-4 h-4" />
          )}
          Send answer
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            discard.mutate();
          }}
          className="btn btn-ghost"
        >
          <X className="w-4 h-4" />
          Discard
        </button>
      </div>
    </div>
  );
}

function ReplyBox({ channel }: { channel: GroupChatChannel }) {
  const { integrationId, chatId, platform } = channel;
  const queryClient = useQueryClient();
  const [text, setText] = useState('');

  const { data, error } = useQuery({
    queryKey: ['availablePlatforms'],
    queryFn: fetchAvailablePlatforms,
    staleTime: 60_000,
  });

  const send = useMutation({
    mutationFn: () => sendGroupChatMessage(integrationId, chatId, text.trim()),
    onSuccess: () => {
      setText('');
      void queryClient.invalidateQueries({
        queryKey: ['group-chat-messages', integrationId, chatId],
      });
      void queryClient.invalidateQueries({ queryKey: ['group-chat-channels'] });
    },
  });
  const canSend = !!text.trim() && !send.isPending;

  if (!data) {
    return (
      <ErrorNote
        className="p-4 border-t border-border"
        prefix="Could not check whether this server can send to the channel"
        error={error}
      />
    );
  }
  if (!data.platforms.includes(platform)) {
    return (
      <p className="p-4 border-t border-border text-xs text-muted-foreground">
        Read only: this server cannot send messages to {platform} yet.
      </p>
    );
  }
  return (
    <form
      className="p-4 border-t border-border space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSend) send.mutate();
      }}
    >
      <div className="flex gap-2">
        <textarea
          value={text}
          onChange={(e) => {
            setText(e.target.value);
          }}
          onKeyDown={(e) => {
            // Enter that ends the composition of a character does not send.
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            if (canSend) send.mutate();
          }}
          // What is typed while a message is on its way would be cleared with it.
          readOnly={send.isPending}
          placeholder="Type a reply… (Enter to send, Shift+Enter for newline)"
          rows={2}
          aria-label="Reply message"
          className="flex-1 min-w-0 resize-none rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
        <button type="submit" disabled={!canSend} className="btn btn-primary self-end">
          {send.isPending ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <Send className="w-4 h-4" />
          )}
          Send
        </button>
      </div>
      <ErrorNote prefix="The message was not sent" error={send.error} />
    </form>
  );
}

function MessageBubble({ message }: { message: GroupChatMessage }) {
  const isOutbound = message.direction === 'outbound';
  return (
    <div className={`flex gap-2 ${isOutbound ? 'flex-row-reverse' : 'flex-row'}`}>
      <div
        className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 text-xs ${
          isOutbound ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'
        }`}
      >
        {isOutbound ? <Bot className="w-4 h-4" /> : <User className="w-4 h-4" />}
      </div>
      <div
        className={`max-w-[85%] sm:max-w-[70%] ${isOutbound ? 'items-end' : 'items-start'} flex flex-col`}
      >
        <div
          className={`flex items-center gap-2 mb-0.5 ${isOutbound ? 'flex-row-reverse' : 'flex-row'}`}
        >
          <span className="text-xs font-medium text-foreground truncate max-w-[120px] sm:max-w-none">
            {message.senderName}
          </span>
          {message.personalityName && (
            <span className="text-xs text-primary truncate max-w-[80px] sm:max-w-none">
              🤖 {message.personalityName}
            </span>
          )}
          <span className="text-xs text-muted-foreground shrink-0">
            {timeAgo(message.timestamp)}
          </span>
        </div>
        <div
          className={`rounded-lg px-3 py-2 text-sm whitespace-pre-wrap wrap-break-word ${
            isOutbound
              ? 'bg-primary text-primary-foreground rounded-tr-none'
              : 'bg-muted text-foreground rounded-tl-none'
          }`}
        >
          {message.text}
        </div>
      </div>
    </div>
  );
}
