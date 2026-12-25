import { useRef, useEffect, useCallback, useState, lazy, Suspense } from 'react';
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query';
import {
  Bot,
  ChevronDown,
  Brain,
  MessageSquare,
  MessagesSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Star,
  AlertTriangle,
  GitBranch,
  Loader2,
  RotateCcw,
} from 'lucide-react';
import {
  fetchPersonalities,
  fetchModelInfo,
  rememberChatMessage,
  submitFeedback,
  fetchConversation,
  fetchConversations,
  deleteConversation,
  renameConversation,
  branchFromMessage,
  fetchStrategies,
} from '../api/client';
import { ModelWidget } from './ModelWidget';
import { storedPosition, useChatStream } from '../hooks/useChat';
import { useVoice } from '../hooks/useVoice';
import { usePushToTalk } from '../hooks/usePushToTalk';
import type { ChatMessage, Personality, Conversation } from '../types';
import { GroupChatPage } from './GroupChatPage';

const ReplayDialog = lazy(() =>
  import('./chat/ReplayDialog').then((m) => ({ default: m.ReplayDialog }))
);
const BranchExplorer = lazy(() =>
  import('./chat/BranchExplorer').then((m) => ({ default: m.BranchExplorer }))
);
import { PersonalityAvatar } from './PersonalitiesPage';
import { Link } from 'react-router-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import { MessageBubble } from './chat/MessageBubble';
import { ChatInputArea } from './chat/ChatInputArea';
import { StreamingResponse } from './chat/StreamingResponse';
import { ConversationSidebar } from './chat/ConversationSidebar';

// ── ChatPage ──────────────────────────────────────────────────────────────────

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function ChatPage() {
  const [showModelWidget, setShowModelWidget] = useState(false);
  const [showPersonalityPicker, setShowPersonalityPicker] = useState(false);
  const [selectedPersonalityId, setSelectedPersonalityIdRaw] = useState<string | null>(() =>
    localStorage.getItem('soul:chatPersonalityId')
  );
  const setSelectedPersonalityId = (id: string | null) => {
    if (id) localStorage.setItem('soul:chatPersonalityId', id);
    else localStorage.removeItem('soul:chatPersonalityId');
    setSelectedPersonalityIdRaw(id);
  };
  const [selectedConversationId, setSelectedConversationIdRaw] = useState<string | null>(() =>
    localStorage.getItem('soul:chatConversationId')
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const setSelectedConversationId = (id: string | null) => {
    if (id) localStorage.setItem('soul:chatConversationId', id);
    else localStorage.removeItem('soul:chatConversationId');
    setSelectedConversationIdRaw(id);
  };
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [showReplayDialog, setShowReplayDialog] = useState(false);
  const [showBranchTree, setShowBranchTree] = useState(false);
  const [editingConversationId, setEditingConversationId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [memoryEnabled, setMemoryEnabled] = useState(true);
  const [selectedStrategyId, setSelectedStrategyIdRaw] = useState<string | null>(() =>
    localStorage.getItem('soul:chatStrategyId')
  );
  const setSelectedStrategyId = (id: string | null) => {
    if (id) localStorage.setItem('soul:chatStrategyId', id);
    else localStorage.removeItem('soul:chatStrategyId');
    setSelectedStrategyIdRaw(id);
  };
  const [showStrategyPicker, setShowStrategyPicker] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // Track whether the initial batch of messages has been scrolled to instantly.
  const initialScrollDone = useRef(false);
  const [activeSection, setActiveSection] = useState<'personality' | 'group'>('personality');

  // ── Typing detection refs (Fix 3) ────────────────────────────────────────
  const isTypingRef = useRef(false);
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleTyping = useCallback(() => {
    isTypingRef.current = true;
    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = setTimeout(() => {
      isTypingRef.current = false;
    }, 3000);
  }, []);

  // Cleanup typing timeout on unmount
  useEffect(() => {
    return () => {
      if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
    };
  }, []);

  const queryClient = useQueryClient();

  const { data: personalitiesData } = useQuery({
    queryKey: ['personalities'],
    queryFn: fetchPersonalities,
  });

  const { data: modelInfoData } = useQuery({
    queryKey: ['model-info'],
    queryFn: fetchModelInfo,
  });

  const { data: strategiesData } = useQuery({
    queryKey: ['strategies'],
    queryFn: () => fetchStrategies(),
  });

  const strategies = strategiesData?.items ?? [];
  const selectedStrategy = strategies.find((s) => s.id === selectedStrategyId) ?? null;

  const personalities = personalitiesData?.personalities ?? [];
  const defaultPersonality =
    personalities.find((p) => p.isDefault) ??
    [...personalities].sort((a, b) => a.name.localeCompare(b.name))[0];
  const effectivePersonalityId = selectedPersonalityId ?? defaultPersonality?.id ?? null;
  const personality =
    personalities.find((p) => p.id === effectivePersonalityId) ?? defaultPersonality ?? null;

  const {
    data: conversationsData,
    isLoading: conversationsLoading,
    error: conversationsError,
  } = useQuery({
    queryKey: ['conversations', effectivePersonalityId],
    queryFn: () =>
      fetchConversations({ limit: 50, personalityId: effectivePersonalityId ?? undefined }),
    refetchInterval: () => (isTypingRef.current ? false : 30_000),
  });

  const conversations = conversationsData?.conversations ?? [];

  // The server lets a personality's own model go before the one chosen in the model widget.
  const chatModel = personality?.defaultModel ?? modelInfoData?.current ?? null;
  const currentModel = chatModel ? `${chatModel.provider}/${chatModel.model}` : null;

  const noModelsAvailable =
    modelInfoData !== undefined && Object.keys(modelInfoData.available ?? {}).length === 0;

  const personalityCapabilities = personality?.body?.capabilities ?? [];
  const hasVision = personalityCapabilities.includes('vision');
  const hasAuditory = personalityCapabilities.includes('auditory');

  // Marks belong to a message, not to its number: another conversation has other messages.
  const [expandedMsg, setExpandedMsg] = useState<ChatMessage | null>(null);
  const [remembered, setRemembered] = useState<ReadonlySet<ChatMessage>>(new Set());
  const [feedbackGiven, setFeedbackGiven] = useState<
    ReadonlyMap<ChatMessage, 'positive' | 'negative'>
  >(new Map());
  const [editingMsg, setEditingMsg] = useState<ChatMessage | null>(null);
  const [isBranching, setIsBranching] = useState(false);
  // What went wrong with a message of `conversationId`
  const [actionError, setActionError] = useState<string | null>(null);

  const {
    messages,
    sendMessage,
    isPending,
    clearMessages,
    conversationId,
    isLoadingConversation,
    streamingThinking,
    streamingContent,
    activeToolCalls,
  } = useChatStream({
    personalityId: effectivePersonalityId,
    strategyId: selectedStrategyId,
    conversationId: selectedConversationId,
    memoryEnabled,
    onConversationMissing: () => {
      setSelectedConversationId(null);
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    },
  });

  // Gone when another conversation is shown
  const editingMsgIdx = editingMsg ? messages.indexOf(editingMsg) : -1;
  const editValue = editingMsgIdx >= 0 ? messages[editingMsgIdx].content : '';

  useEffect(() => {
    setActionError(null);
  }, [conversationId]);

  // Refs for stable callbacks
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const conversationIdRef = useRef(conversationId);
  conversationIdRef.current = conversationId;

  // Track whether any tool calls occurred during the current stream
  const [hadActiveTools, setHadActiveTools] = useState(false);
  useEffect(() => {
    if (activeToolCalls.length > 0) setHadActiveTools(true);
  }, [activeToolCalls.length]);
  useEffect(() => {
    if (!isPending) setHadActiveTools(false);
  }, [isPending]);

  // Refresh conversation list when a new conversation is created
  useEffect(() => {
    if (conversationId && !selectedConversationId) {
      setSelectedConversationId(conversationId);
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    }
  }, [conversationId, selectedConversationId, queryClient]);

  const refreshConversations = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    void queryClient.invalidateQueries({ queryKey: ['branch-tree'] });
  }, [queryClient]);

  const deleteMutation = useMutation({
    mutationFn: deleteConversation,
    onSuccess: (_result, deletedId) => {
      refreshConversations();
      if (deletedId === selectedConversationId) {
        setSelectedConversationId(null);
        clearMessages();
      }
    },
  });

  const renameMutation = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) => renameConversation(id, title),
    onSuccess: () => {
      refreshConversations();
      setEditingConversationId(null);
    },
  });
  const sidebarError = renameMutation.error
    ? `Not renamed: ${renameMutation.error.message}`
    : deleteMutation.error
      ? `Not deleted: ${deleteMutation.error.message}`
      : conversationsError
        ? `The conversations could not be loaded: ${conversationsError.message}`
        : null;

  // ── Stable callbacks for MessageBubble (memo-safe) ────────────────────────

  const handleToggleBrain = useCallback((i: number) => {
    const msg = messagesRef.current[i];
    setExpandedMsg((prev) => (prev === msg ? null : msg));
  }, []);

  // Messages with a request under way, so that a second click does not store them twice
  const beingStored = useRef(new Set<ChatMessage>());
  const store = useCallback(
    (msg: ChatMessage, save: () => Promise<unknown>, onStored: () => void, refused: string) => {
      if (beingStored.current.has(msg)) return;
      beingStored.current.add(msg);
      setActionError(null);
      save()
        .then(onStored, (err: unknown) => {
          setActionError(`${refused}: ${errorText(err)}`);
        })
        .finally(() => {
          beingStored.current.delete(msg);
        });
    },
    []
  );

  const handleRemember = useCallback(
    (i: number) => {
      const msg = messagesRef.current[i];
      store(
        msg,
        () => rememberChatMessage(msg.content),
        () => {
          setRemembered((prev) => new Set(prev).add(msg));
        },
        'Not remembered'
      );
    },
    [store]
  );

  const handleFeedback = useCallback(
    (i: number, feedback: 'positive' | 'negative') => {
      const msg = messagesRef.current[i];
      store(
        msg,
        () => submitFeedback(conversationIdRef.current ?? 'default', `msg_${i}`, feedback),
        () => {
          setFeedbackGiven((prev) => new Map(prev).set(msg, feedback));
        },
        'Feedback not stored'
      );
    },
    [store]
  );

  const handleEditStart = useCallback((i: number) => {
    setEditingMsg(messagesRef.current[i]);
  }, []);

  /** A new conversation with the messages up to `index`; null when none of them is stored. */
  const branchAt = useCallback(async (cid: string, index: number) => {
    const shown = messagesRef.current;
    const position =
      shown[index]?.position ??
      (index < 0 ? -1 : storedPosition(shown, index, await fetchConversation(cid)));
    return position < 0 ? null : await branchFromMessage(cid, position);
  }, []);

  const handleBranch = useCallback(
    async (messageIndex: number) => {
      const cid = conversationIdRef.current;
      setActionError(null);
      setIsBranching(true);
      try {
        const branch = cid ? await branchAt(cid, messageIndex) : null;
        if (!branch) throw new Error('the server has not stored this message');
        refreshConversations();
        if (conversationIdRef.current === cid) setSelectedConversationId(branch.id);
      } catch (err) {
        setActionError(`No branch created: ${errorText(err)}`);
      } finally {
        setIsBranching(false);
      }
    },
    [branchAt, refreshConversations, setSelectedConversationId]
  );

  const handleCancelEdit = useCallback(() => {
    setEditingMsg(null);
  }, []);

  /** Resolves with false when the text was not sent and has to stay in the input. */
  const handleSendWrapper = useCallback(
    async (text: string) => {
      setActionError(null);
      if (editingMsgIdx < 0) {
        void sendMessage(text);
        return true;
      }
      // Stored messages cannot be replaced, so the edited one goes on in a branch without them.
      const cid = conversationIdRef.current;
      const kept = messagesRef.current.slice(0, editingMsgIdx);
      setIsBranching(true);
      try {
        const branch = cid ? await branchAt(cid, editingMsgIdx - 1) : null;
        refreshConversations();
        if (conversationIdRef.current !== cid) return true;
        const branchId = branch?.id ?? null;
        setSelectedConversationId(branchId);
        setEditingMsg(null);
        void sendMessage(text, { conversationId: branchId, messages: kept });
        return true;
      } catch (err) {
        setActionError(`Not sent: ${errorText(err)}`);
        return false;
      } finally {
        setIsBranching(false);
      }
    },
    [branchAt, editingMsgIdx, refreshConversations, sendMessage, setSelectedConversationId]
  );

  // ── Conversation management callbacks ────────────────────────────────────

  const handleNewChat = useCallback(() => {
    initialScrollDone.current = false;
    setSelectedConversationId(null);
    clearMessages();
  }, [clearMessages]);

  const handleSelectConversation = useCallback((conv: Conversation) => {
    initialScrollDone.current = false;
    setSelectedConversationId(conv.id);
    setSidebarOpen(false);
  }, []);

  const handleDeleteConversation = useCallback(
    (e: React.MouseEvent, id: string) => {
      e.stopPropagation();
      deleteMutation.mutate(id);
    },
    [deleteMutation]
  );

  const handleStartRename = useCallback((e: React.MouseEvent, conv: Conversation) => {
    e.stopPropagation();
    renameMutation.reset();
    setEditingConversationId(conv.id);
    setEditTitle(conv.title);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleConfirmRename = useCallback(
    (e: React.SyntheticEvent) => {
      e.stopPropagation();
      if (editingConversationId && editTitle.trim()) {
        renameMutation.mutate({ id: editingConversationId, title: editTitle.trim() });
      }
    },
    [editingConversationId, editTitle, renameMutation]
  );

  const handleCancelRename = useCallback((e: React.SyntheticEvent) => {
    e.stopPropagation();
    renameMutation.reset();
    setEditingConversationId(null);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const voice = useVoice();

  const ptt = usePushToTalk(
    { hotkey: 'ctrl+shift+v', maxDurationMs: 60000, silenceTimeoutMs: 2000 },
    () => {
      // Transcript is handled inside ChatInputArea via ptt.transcript prop
    }
  );

  // Speak assistant messages when voice is enabled
  const lastMsgCount = useRef(0);
  useEffect(() => {
    if (messages.length > lastMsgCount.current) {
      const latest = messages[messages.length - 1];
      if (latest.role === 'assistant' && !latest.isError && voice.voiceEnabled) {
        voice.speak(latest.content);
      }
    }
    lastMsgCount.current = messages.length;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length, voice.voiceEnabled, voice.speak, messages]);

  // Auto-scroll on new messages / streaming
  useEffect(() => {
    if (!messagesEndRef.current || typeof messagesEndRef.current.scrollIntoView !== 'function')
      return;
    if (!initialScrollDone.current) {
      messagesEndRef.current.scrollIntoView({ behavior: 'instant' });
      if (messages.length > 0) initialScrollDone.current = true;
    } else {
      messagesEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages.length, isPending]);

  // ── Virtual scrolling (Fix 6) ─────────────────────────────────────────────

  const rowVirtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => containerRef.current,
    estimateSize: () => 120,
    overscan: 5,
    measureElement: (el) => el.getBoundingClientRect().height,
  });

  return (
    <div className="flex flex-col h-[calc(100vh-100px)] sm:h-[calc(100vh-140px)]">
      {/* Page header */}
      <div className="pb-2 shrink-0">
        <h1 className="text-xl sm:text-2xl font-bold tracking-tight">Chat</h1>
        <p className="text-sm text-muted-foreground mt-0.5">
          Converse with your AI personalities — switch agents, recall memory, or go hands-free with
          voice
        </p>
      </div>
      {/* Tab bar */}
      <div className="flex border-b border-border shrink-0">
        <button
          onClick={() => {
            setActiveSection('personality');
          }}
          className={`flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            activeSection === 'personality'
              ? 'border-primary text-primary'
              : 'border-transparent text-muted-foreground hover:text-foreground'
          }`}
        >
          <MessageSquare className="w-4 h-4" />
          Personality Chat
        </button>
        <button
          onClick={() => {
            setActiveSection('group');
          }}
          className={`flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            activeSection === 'group'
              ? 'border-primary text-primary'
              : 'border-transparent text-muted-foreground hover:text-foreground'
          }`}
        >
          <MessagesSquare className="w-4 h-4" />
          Group Chat
        </button>
      </div>
      {activeSection === 'personality' ? (
        <div className="flex flex-1 min-h-0 gap-0 relative">
          {/* Conversation Sidebar — collapsible */}
          {sidebarOpen && (
            <ConversationSidebar
              conversations={conversations}
              conversationsLoading={conversationsLoading}
              selectedConversationId={selectedConversationId}
              editingConversationId={editingConversationId}
              editTitle={editTitle}
              error={sidebarError}
              personality={personality}
              onNewChat={handleNewChat}
              onSelectConversation={handleSelectConversation}
              onDeleteConversation={handleDeleteConversation}
              onStartRename={handleStartRename}
              onConfirmRename={handleConfirmRename}
              onCancelRename={handleCancelRename}
              onEditTitleChange={setEditTitle}
              onClose={() => {
                setSidebarOpen(false);
              }}
            />
          )}

          {/* Sidebar toggle button */}
          <button
            onClick={() => {
              setSidebarOpen((v) => !v);
            }}
            className={`absolute top-0 z-20 p-1.5 rounded-md hover:bg-muted/50 text-muted-foreground hover:text-foreground transition-colors ${
              sidebarOpen ? 'left-64 sm:left-64' : 'left-0'
            }`}
            data-testid="sidebar-toggle"
            title={sidebarOpen ? 'Hide conversations' : 'Show conversations'}
          >
            {sidebarOpen ? (
              <PanelLeftClose className="w-5 h-5" />
            ) : (
              <PanelLeftOpen className="w-5 h-5" />
            )}
          </button>

          {/* Main Chat Area */}
          <div
            // Beside the button that opens the list; next to the open list there is room for it
            className="flex-1 flex flex-col min-w-0 pl-8"
          >
            {/* Header */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b mb-4">
              <div className="relative">
                <button
                  onClick={() => {
                    setShowPersonalityPicker((v) => !v);
                  }}
                  className="flex items-center gap-3 hover:bg-muted/50 rounded-lg px-2 py-1.5 transition-colors"
                  data-testid="personality-selector"
                >
                  {personality ? (
                    <div className="w-6 h-6 rounded-full overflow-hidden shrink-0 flex items-center justify-center bg-muted text-primary">
                      <PersonalityAvatar personality={personality} size={24} />
                    </div>
                  ) : (
                    <Bot className="w-6 h-6 text-primary shrink-0" />
                  )}
                  <div className="text-left">
                    <div className="flex items-center gap-1.5">
                      <h2 className="text-lg font-semibold">
                        Chat{personality ? ` with ${personality.name}` : ''}
                      </h2>
                      {personality?.isDefault && (
                        <span title="Default personality">
                          <Star className="w-3.5 h-3.5 fill-current text-primary shrink-0" />
                        </span>
                      )}
                      <ChevronDown className="w-4 h-4 text-muted-foreground" />
                    </div>
                    {personality?.description && (
                      <p className="text-xs text-muted-foreground hidden sm:block">
                        {personality.description}
                      </p>
                    )}
                  </div>
                </button>

                {showPersonalityPicker && personalities.length > 1 && (
                  <div className="absolute left-0 right-0 sm:right-auto top-full mt-1 z-50 card shadow-lg w-full sm:w-80 max-h-64 overflow-y-auto">
                    {personalities.map((p: Personality) => (
                      <button
                        key={p.id}
                        onClick={() => {
                          setSelectedPersonalityId(p.id);
                          setShowPersonalityPicker(false);
                          setSelectedConversationId(null);
                          clearMessages();
                        }}
                        className={`w-full flex items-center gap-3 px-3 py-2.5 text-left hover:bg-muted/50 transition-colors ${
                          p.id === effectivePersonalityId
                            ? 'bg-primary/15 border-l-2 border-primary'
                            : ''
                        }`}
                        data-testid={`personality-option-${p.id}`}
                      >
                        <div className="w-5 h-5 rounded-full overflow-hidden shrink-0 flex items-center justify-center bg-muted text-primary">
                          <PersonalityAvatar personality={p} size={20} />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="text-sm font-medium truncate">{p.name}</span>
                            {p.isActive && <span className="text-xs text-success">(active)</span>}
                            {p.isDefault && <span className="text-xs text-primary">(default)</span>}
                          </div>
                          {p.description && (
                            <p className="text-xs text-muted-foreground truncate">
                              {p.description}
                            </p>
                          )}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="relative flex items-center gap-2">
                <button
                  onClick={() => {
                    setMemoryEnabled((v) => !v);
                  }}
                  className={`flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-full border transition-colors ${
                    memoryEnabled
                      ? 'bg-primary/15 border-primary text-primary'
                      : 'btn-ghost text-muted-foreground'
                  }`}
                  title={
                    memoryEnabled
                      ? 'Memory is on — replies draw on stored memories and knowledge'
                      : 'Memory is off — stored memories and knowledge are not used'
                  }
                >
                  <Brain className="w-3.5 h-3.5" />
                  {memoryEnabled ? 'Memory On' : 'Memory Off'}
                </button>
                <button
                  onClick={() => {
                    setShowModelWidget((v) => !v);
                  }}
                  className="btn-ghost text-xs px-3 py-1.5 rounded-full border font-mono max-w-40 truncate"
                  title={currentModel ?? 'Select model'}
                >
                  {chatModel?.model ?? 'Model'}
                </button>
                {showModelWidget && (
                  <div className="absolute right-0 top-full mt-2 z-50">
                    <ModelWidget
                      ownModelOf={personality?.defaultModel ? personality : undefined}
                      onClose={() => {
                        setShowModelWidget(false);
                      }}
                    />
                  </div>
                )}

                {/* Strategy picker */}
                <div className="relative">
                  <button
                    onClick={() => {
                      setShowStrategyPicker((v) => !v);
                    }}
                    className={`btn-ghost text-xs px-3 py-1.5 rounded-full border max-w-40 truncate ${
                      selectedStrategy ? 'bg-primary/15 border-primary text-primary' : ''
                    }`}
                    title={selectedStrategy?.name ?? 'Select reasoning strategy'}
                  >
                    {selectedStrategy?.name ?? 'Strategy'}
                  </button>
                  {showStrategyPicker && (
                    <div className="absolute right-0 top-full mt-2 z-50 card p-2 shadow-lg min-w-56 max-h-60 overflow-y-auto">
                      <button
                        onClick={() => {
                          setSelectedStrategyId(null);
                          setShowStrategyPicker(false);
                        }}
                        className={`w-full text-left px-3 py-2 text-xs rounded hover:bg-muted ${
                          !selectedStrategyId ? 'bg-muted font-medium' : ''
                        }`}
                      >
                        None (default)
                      </button>
                      {strategies.map((s) => (
                        <button
                          key={s.id}
                          onClick={() => {
                            setSelectedStrategyId(s.id);
                            setShowStrategyPicker(false);
                          }}
                          className={`w-full text-left px-3 py-2 text-xs rounded hover:bg-muted ${
                            selectedStrategyId === s.id ? 'bg-muted font-medium' : ''
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <span>{s.name}</span>
                            <span className="text-muted-foreground text-[10px] px-1 py-0.5 rounded-sm bg-muted">
                              {s.category}
                            </span>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Replay & Branches — only visible on existing conversations */}
                {selectedConversationId && (
                  <>
                    <button
                      onClick={() => {
                        setShowReplayDialog(true);
                      }}
                      className="btn-ghost text-xs px-2 py-1.5 rounded-full border"
                      title="Replay with different model"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => {
                        setShowBranchTree((v) => !v);
                      }}
                      className={`btn-ghost text-xs px-2 py-1.5 rounded-full border ${showBranchTree ? 'bg-primary/15 border-primary text-primary' : ''}`}
                      title="View branch tree"
                    >
                      <GitBranch className="w-3.5 h-3.5" />
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Messages — virtualised list */}
            <div
              ref={containerRef}
              className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden pb-4"
            >
              {isLoadingConversation && (
                <div className="flex items-center justify-center h-full text-muted-foreground">
                  <Loader2 className="w-6 h-6 animate-spin" aria-label="Loading conversation" />
                </div>
              )}
              {messages.length === 0 && !isLoadingConversation && (
                <div className="flex items-center justify-center h-full text-muted-foreground">
                  <div className="text-center">
                    <Bot className="w-12 h-12 mx-auto mb-3 opacity-30" />
                    {personalitiesData && personalities.length === 0 ? (
                      <>
                        <p className="text-sm font-medium">No personalities configured.</p>
                        <p className="text-xs mt-1">
                          <Link to="/personality" className="text-primary hover:underline">
                            Create a personality
                          </Link>{' '}
                          to start chatting.
                        </p>
                      </>
                    ) : (
                      <>
                        <p className="text-sm">
                          Start a conversation{personality ? ` with ${personality.name}` : ''}.
                        </p>
                        {currentModel && (
                          <p className="text-xs mt-1 text-primary/70">
                            Using Model: {currentModel}
                          </p>
                        )}
                        <p className="text-xs mt-1">Conversations are automatically saved.</p>
                      </>
                    )}
                  </div>
                </div>
              )}

              {/* Virtualised message rows */}
              <div style={{ height: rowVirtualizer.getTotalSize(), position: 'relative' }}>
                {rowVirtualizer.getVirtualItems().map((virtualRow) => {
                  const msg = messages[virtualRow.index];
                  const i = virtualRow.index;
                  return (
                    <div
                      key={virtualRow.key}
                      data-index={virtualRow.index}
                      ref={rowVirtualizer.measureElement}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        transform: `translateY(${virtualRow.start}px)`,
                      }}
                    >
                      <div className="pb-4">
                        <MessageBubble
                          msg={msg}
                          index={i}
                          personality={personality ?? undefined}
                          isExpanded={expandedMsg === msg}
                          isRemembered={remembered.has(msg)}
                          feedbackValue={feedbackGiven.get(msg)}
                          isBeingEdited={editingMsgIdx === i}
                          isPending={isPending || isBranching}
                          onToggleBrain={handleToggleBrain}
                          onRemember={handleRemember}
                          onFeedback={handleFeedback}
                          onEditStart={handleEditStart}
                          onBranch={(idx) => void handleBranch(idx)}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Live streaming response */}
              {isPending && (
                <StreamingResponse
                  personality={personality}
                  streamingThinking={streamingThinking}
                  streamingContent={streamingContent}
                  activeToolCalls={activeToolCalls}
                  hadActiveTools={hadActiveTools}
                />
              )}

              <div ref={messagesEndRef} />
            </div>

            {/* No provider key warning */}
            {noModelsAvailable && (
              <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-warning/10 border border-warning/30 text-warning text-sm">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>
                  No AI provider API keys configured. Add one in{' '}
                  <a href="/settings" className="underline font-medium">
                    Administration &gt; Secrets
                  </a>{' '}
                  to enable chat.
                </span>
              </div>
            )}

            {actionError && (
              <div role="alert" className="mb-2 text-sm text-destructive">
                {actionError}
              </div>
            )}

            {/* Input area — decoupled local state */}
            <ChatInputArea
              onSend={handleSendWrapper}
              isPending={isPending || isBranching}
              isLoading={isLoadingConversation}
              disabled={noModelsAvailable}
              editValue={editValue}
              onCancelEdit={handleCancelEdit}
              isEditing={editingMsgIdx >= 0}
              voice={voice}
              ptt={ptt}
              hasVision={hasVision}
              hasAuditory={hasAuditory}
              personalityName={personality?.name}
              onTyping={handleTyping}
            />
          </div>

          {/* Branch explorer side panel: beside the chat, where the tree gets a height */}
          {showBranchTree && selectedConversationId && (
            <Suspense fallback={null}>
              <div className="absolute inset-y-0 right-0 z-20 w-full sm:w-96 lg:static lg:shrink-0">
                <BranchExplorer
                  conversationId={selectedConversationId}
                  activeConversationId={selectedConversationId}
                  onNavigate={(id) => {
                    setSelectedConversationId(id);
                  }}
                  onCompare={(sourceId, targetId) => {
                    setSelectedConversationId(sourceId);
                    void queryClient.invalidateQueries({ queryKey: ['conversation', targetId] });
                  }}
                  onClose={() => {
                    setShowBranchTree(false);
                  }}
                />
              </div>
            </Suspense>
          )}
        </div>
      ) : (
        <div className="flex-1 min-h-0">
          <GroupChatPage />
        </div>
      )}

      {/* Replay dialog modal */}
      {showReplayDialog && selectedConversationId && (
        <Suspense fallback={null}>
          <ReplayDialog
            conversationId={selectedConversationId}
            open={showReplayDialog}
            onClose={() => {
              setShowReplayDialog(false);
            }}
            onReplayDone={(replayId) => {
              setSelectedConversationId(replayId);
              setShowReplayDialog(false);
              refreshConversations();
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
