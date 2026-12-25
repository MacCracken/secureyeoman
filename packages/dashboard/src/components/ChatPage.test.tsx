// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ChatPage } from './ChatPage';
import { createModelInfoResponse } from '../test/mocks';

// ── Mock virtualizer (jsdom has no real layout engine) ───────────
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, i) => ({
        index: i,
        key: i,
        start: i * 120,
        size: 120,
      })),
    getTotalSize: () => count * 120,
    measureElement: () => {},
    scrollToIndex: vi.fn(),
  }),
}));

// ── Mock API client ──────────────────────────────────────────────
vi.mock('../api/client', () => ({
  fetchPersonalities: vi.fn(),
  fetchModelInfo: vi.fn(),
  fetchStrategies: vi.fn(),
  branchFromMessage: vi.fn(),
  rememberChatMessage: vi.fn(),
  submitFeedback: vi.fn().mockResolvedValue({}),
  fetchConversations: vi.fn(),
  fetchConversation: vi.fn(),
  createConversation: vi.fn(),
  deleteConversation: vi.fn(),
  renameConversation: vi.fn(),
  getAccessToken: vi.fn().mockReturnValue(null),
  authorizedFetch: (url: string, init: RequestInit) => fetch(url, init),
}));

vi.mock('./chat/BranchExplorer', () => ({
  BranchExplorer: () => <div data-testid="branch-explorer" />,
}));

// ── Mock ModelWidget to keep test focused ────────────────────────
vi.mock('./ModelWidget', () => ({
  ModelWidget: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="model-widget">
      <button onClick={onClose}>Close</button>
    </div>
  ),
}));

import * as api from '../api/client';

const mockFetchPersonalities = vi.mocked(api.fetchPersonalities);
const mockFetchModelInfo = vi.mocked(api.fetchModelInfo);
const mockRememberChatMessage = vi.mocked(api.rememberChatMessage);
const mockFetchConversations = vi.mocked(api.fetchConversations);
const mockFetchConversation = vi.mocked(api.fetchConversation);
const mockCreateConversation = vi.mocked(api.createConversation);
const mockDeleteConversation = vi.mocked(api.deleteConversation);
const mockRenameConversation = vi.mocked(api.renameConversation);
const mockBranchFromMessage = vi.mocked(api.branchFromMessage);
const mockFetchStrategies = vi.mocked(api.fetchStrategies);
const mockSubmitFeedback = vi.mocked(api.submitFeedback);
const _mockRenameConversation = vi.mocked(api.renameConversation);

// ── SSE stream helpers ────────────────────────────────────────────

function encodeSse(events: Array<Record<string, unknown>>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    },
  });
}

function createStreamResponse(events: Array<Record<string, unknown>>): Response {
  return new Response(encodeSse(events), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

const MODEL = createModelInfoResponse().current.model;

const DEFAULT_DONE_EVENT = {
  type: 'done',
  content: 'Hello! I am FRIDAY, your AI assistant.',
  model: MODEL,
  provider: 'anthropic',
  tokensUsed: 150,
  creationEvents: [],
};

let mockFetch: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;

// ── Helpers ──────────────────────────────────────────────────────

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
    },
  });
}

function renderComponent() {
  const qc = createQueryClient();
  const result = render(
    <QueryClientProvider client={qc}>
      <ChatPage />
    </QueryClientProvider>
  );
  return { qc, ...result };
}

const defaultPersonality = {
  id: 'p-1',
  name: 'FRIDAY',
  description: 'Friendly AI assistant',
  systemPrompt: 'You are FRIDAY.',
  traits: {},
  sex: 'unspecified' as const,
  voice: '',
  preferredLanguage: '',
  defaultModel: null,
  modelFallbacks: [] as Array<{ provider: string; model: string }>,
  includeArchetypes: true,
  injectDateTime: false,
  empathyResonance: false,
  avatarUrl: null,
  isActive: true,
  isDefault: true,
  createdAt: Date.now(),
  updatedAt: Date.now(),
};

const conv = (id: string) => ({
  id,
  title: `Title ${id}`,
  personalityId: null,
  messageCount: 1,
  parentConversationId: null,
  forkMessageIndex: null,
  branchLabel: null,
  createdAt: 1,
  updatedAt: 1,
});

/** Conversations as the server has them, with the messages after the first `notLoaded` ones. */
function storeConversations(stored: Record<string, string[]>, notLoaded = 0) {
  const ids = Object.keys(stored);
  mockFetchConversations.mockResolvedValue({ conversations: ids.map(conv), total: ids.length });
  mockFetchConversation.mockImplementation((id) =>
    Promise.resolve({
      ...conv(id),
      messageCount: notLoaded + stored[id].length,
      messages: stored[id].map((content, i) => ({
        id: `${id}-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content,
        createdAt: i,
      })),
    } as never)
  );
}

/** The bodies of the chat requests so far. */
const chatRequests = () =>
  mockFetch.mock.calls
    .filter(([url]) => url === '/api/v1/chat/stream')
    .map(([, init]) => JSON.parse(init!.body as string));

// ── Tests ────────────────────────────────────────────────────────

describe('ChatPage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    mockFetch = vi
      .fn<(url: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValue(createStreamResponse([DEFAULT_DONE_EVENT]));
    vi.stubGlobal('fetch', mockFetch);
    mockFetchPersonalities.mockResolvedValue({
      personalities: [defaultPersonality],
    });
    mockFetchConversations.mockResolvedValue({ conversations: [], total: 0 });
    mockFetchModelInfo.mockRejectedValue(new Error('Database not available'));
    mockFetchStrategies.mockResolvedValue({ items: [], total: 0 });
    mockSubmitFeedback.mockResolvedValue({ stored: true });
    mockFetchConversation.mockResolvedValue({
      id: 'conv-new',
      title: 'Hello!',
      personalityId: null,
      messageCount: 0,
      parentConversationId: null,
      forkMessageIndex: null,
      branchLabel: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
    });
    mockCreateConversation.mockResolvedValue({
      id: 'conv-new',
      title: 'Hello!',
      personalityId: null,
      messageCount: 0,
      parentConversationId: null,
      forkMessageIndex: null,
      branchLabel: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });

  it('renders the Chat heading with personality name', async () => {
    renderComponent();
    await waitFor(() => {
      expect(screen.getByText(/Chat with FRIDAY/)).toBeInTheDocument();
    });
  });

  it('renders empty state message', () => {
    renderComponent();
    expect(screen.getByText(/Start a conversation/)).toBeInTheDocument();
  });

  it('renders sidebar toggle button', () => {
    renderComponent();
    expect(screen.getByTestId('sidebar-toggle')).toBeInTheDocument();
  });

  it('opens the branch explorer beside the chat, not below it', async () => {
    // The restored conversation must be in the list, or the page drops it once the list loads.
    mockFetchConversations.mockResolvedValue({
      conversations: [
        {
          id: 'conv-1',
          title: 'Planning',
          personalityId: 'p-1',
          messageCount: 2,
          parentConversationId: null,
          forkMessageIndex: null,
          branchLabel: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      total: 1,
    });
    localStorage.setItem('soul:chatConversationId', 'conv-1');
    const user = userEvent.setup();
    renderComponent();
    await screen.findByText(/Chat with FRIDAY/);
    await waitFor(() => {
      expect(mockFetchConversations).toHaveBeenCalled();
    });

    await user.click(await screen.findByTitle('View branch tree'));
    const explorer = await screen.findByTestId('branch-explorer');
    // The chat row holds the conversation toggle and the chat; outside it, the panel had no height.
    expect(screen.getByTestId('sidebar-toggle').parentElement).toContainElement(explorer);
  });

  it('opens conversation sidebar on toggle click', async () => {
    const user = userEvent.setup();
    renderComponent();

    // Sidebar collapsed by default
    expect(screen.queryByTestId('conversation-sidebar')).not.toBeInTheDocument();

    // Open it
    await user.click(screen.getByTestId('sidebar-toggle'));
    expect(screen.getByTestId('conversation-sidebar')).toBeInTheDocument();
    expect(screen.getByTestId('new-chat-btn')).toBeInTheDocument();
  });

  it('renders conversation list from API', async () => {
    mockFetchConversations.mockResolvedValue({
      conversations: [
        {
          id: 'conv-1',
          title: 'First chat',
          personalityId: null,
          messageCount: 5,
          parentConversationId: null,
          forkMessageIndex: null,
          branchLabel: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        {
          id: 'conv-2',
          title: 'Second chat',
          personalityId: null,
          messageCount: 3,
          parentConversationId: null,
          forkMessageIndex: null,
          branchLabel: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      total: 2,
    });

    const user = userEvent.setup();
    renderComponent();

    // Open sidebar
    await user.click(screen.getByTestId('sidebar-toggle'));

    await waitFor(() => {
      expect(screen.getByText('First chat')).toBeInTheDocument();
      expect(screen.getByText('Second chat')).toBeInTheDocument();
    });
  });

  it('sends a message and displays the response', async () => {
    const user = userEvent.setup();
    renderComponent();

    const textarea = screen.getByPlaceholderText(/Message/);
    await user.type(textarea, 'Hello!{enter}');

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/v1/chat/stream',
        expect.objectContaining({ method: 'POST' })
      );
    });

    const body = JSON.parse(
      mockFetch.mock.calls.find((c: unknown[]) => (c[0] as string) === '/api/v1/chat/stream')![1]
        .body
    );
    expect(body.message).toBe('Hello!');

    await waitFor(() => {
      expect(screen.getByText('Hello! I am FRIDAY, your AI assistant.')).toBeInTheDocument();
    });
  });

  it('auto-creates conversation on first message send', async () => {
    const user = userEvent.setup();
    renderComponent();

    const textarea = screen.getByPlaceholderText(/Message/);
    await user.type(textarea, 'Hello!{enter}');

    await waitFor(() => {
      expect(mockCreateConversation).toHaveBeenCalledWith('Hello!', expect.anything());
    });

    // The stream request should include the conversationId
    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/v1/chat/stream',
        expect.objectContaining({ method: 'POST' })
      );
    });
    const streamCall = mockFetch.mock.calls.find(
      (c: unknown[]) => (c[0] as string) === '/api/v1/chat/stream'
    )!;
    const body = JSON.parse(streamCall[1].body);
    expect(body.conversationId).toBe('conv-new');
  });

  it('shows the user message in the chat', async () => {
    const user = userEvent.setup();
    renderComponent();

    const textarea = screen.getByPlaceholderText(/Message/);
    await user.type(textarea, 'Test message{enter}');

    await waitFor(() => {
      expect(screen.getByText('Test message')).toBeInTheDocument();
    });
  });

  it('disables input while loading', async () => {
    let resolveStream: () => void;
    mockFetch.mockImplementation((url: string) => {
      if (url === '/api/v1/chat/stream') {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            resolveStream = () => {
              controller.enqueue(
                new TextEncoder().encode(`data: ${JSON.stringify(DEFAULT_DONE_EVENT)}\n\n`)
              );
              controller.close();
            };
          },
        });
        return Promise.resolve(new Response(stream, { status: 200 }));
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });

    const user = userEvent.setup();
    renderComponent();

    const textarea = screen.getByPlaceholderText(/Message/);
    await user.type(textarea, 'Hello!{enter}');

    await waitFor(() => {
      expect(textarea).toBeDisabled();
    });

    // Complete the stream
    resolveStream!();

    await waitFor(() => {
      expect(textarea).not.toBeDisabled();
    });
  });

  it('toggles model widget on button click', async () => {
    const user = userEvent.setup();
    renderComponent();

    const modelButton = screen.getByText('Model');
    await user.click(modelButton);

    expect(screen.getByTestId('model-widget')).toBeInTheDocument();

    // Close it
    await user.click(screen.getByText('Close'));
    expect(screen.queryByTestId('model-widget')).not.toBeInTheDocument();
  });

  it('displays error message on chat failure', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url === '/api/v1/chat/stream') return Promise.reject(new Error('Network error'));
      return Promise.resolve(new Response('{}', { status: 200 }));
    });

    const user = userEvent.setup();
    renderComponent();

    const textarea = screen.getByPlaceholderText(/Message/);
    await user.type(textarea, 'Hello!{enter}');

    await waitFor(() => {
      expect(screen.getByText(/Error: Network error/)).toBeInTheDocument();
    });
  });

  it('switches personality and sends correct personalityId', async () => {
    mockFetchPersonalities.mockResolvedValue({
      personalities: [
        defaultPersonality,
        {
          id: 'p-2',
          name: 'JARVIS',
          description: 'Snarky butler',
          systemPrompt: '',
          traits: {},
          sex: 'male' as const,
          voice: '',
          preferredLanguage: '',
          defaultModel: null,
          modelFallbacks: [] as Array<{ provider: string; model: string }>,
          includeArchetypes: true,
          injectDateTime: false,
          empathyResonance: false,
          avatarUrl: null,
          isActive: false,
          isDefault: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
    });

    const user = userEvent.setup();
    renderComponent();

    // Wait for personalities to load
    await waitFor(() => {
      expect(screen.getByText(/Chat with FRIDAY/)).toBeInTheDocument();
    });

    // Open personality picker and select JARVIS
    await user.click(screen.getByTestId('personality-selector'));
    await user.click(screen.getByTestId('personality-option-p-2'));

    // Verify heading updated
    expect(screen.getByText(/Chat with JARVIS/)).toBeInTheDocument();

    // Send a message and verify it goes with p-2
    const textarea = screen.getByPlaceholderText(/Message JARVIS/);
    await user.type(textarea, 'Hello JARVIS!{enter}');

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/v1/chat/stream',
        expect.objectContaining({ method: 'POST' })
      );
    });

    const streamCall = mockFetch.mock.calls.find(
      (c: unknown[]) => (c[0] as string) === '/api/v1/chat/stream'
    )!;
    const body = JSON.parse(streamCall[1].body);
    expect(body.personalityId).toBe('p-2');
  });

  // ── Brain integration tests ─────────────────────────────────────

  it('shows Brain context indicator when brainContext is present', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url === '/api/v1/chat/stream') {
        return Promise.resolve(
          createStreamResponse([
            {
              ...DEFAULT_DONE_EVENT,
              brainContext: {
                memoriesUsed: 2,
                knowledgeUsed: 1,
                contextSnippets: ['[episodic] User likes TypeScript', '[coding] TS is typed JS'],
              },
            },
          ])
        );
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });

    const user = userEvent.setup();
    renderComponent();

    const textarea = screen.getByPlaceholderText(/Message/);
    await user.type(textarea, 'Hello!{enter}');

    await waitFor(() => {
      expect(screen.getByTestId('brain-indicator-1')).toBeInTheDocument();
    });

    // Badge should show total count (2 memories + 1 knowledge = 3)
    expect(screen.getByTestId('brain-indicator-1')).toHaveTextContent('3');
  });

  it('hides Brain context indicator when no context was used', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url === '/api/v1/chat/stream') {
        return Promise.resolve(
          createStreamResponse([
            {
              ...DEFAULT_DONE_EVENT,
              brainContext: { memoriesUsed: 0, knowledgeUsed: 0, contextSnippets: [] },
            },
          ])
        );
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });

    const user = userEvent.setup();
    renderComponent();

    const textarea = screen.getByPlaceholderText(/Message/);
    await user.type(textarea, 'Hello!{enter}');

    await waitFor(() => {
      expect(screen.getByText('Hello! I am FRIDAY, your AI assistant.')).toBeInTheDocument();
    });

    expect(screen.queryByTestId('brain-indicator-1')).not.toBeInTheDocument();
  });

  it('Remember button calls the remember API', async () => {
    mockRememberChatMessage.mockResolvedValue({
      memory: {
        id: 'mem-1',
        personalityId: null,
        type: 'episodic',
        content: 'test',
        source: 'dashboard_chat',
        importance: 0.5,
        createdAt: Date.now(),
      },
    });

    const user = userEvent.setup();
    renderComponent();

    const textarea = screen.getByPlaceholderText(/Message/);
    await user.type(textarea, 'Hello!{enter}');

    await waitFor(() => {
      expect(screen.getByText('Hello! I am FRIDAY, your AI assistant.')).toBeInTheDocument();
    });

    // Click the remember button on the assistant message (index 1)
    const rememberBtn = screen.getByTestId('remember-btn-1');
    await user.click(rememberBtn);

    await waitFor(() => {
      expect(mockRememberChatMessage).toHaveBeenCalledWith(
        'Hello! I am FRIDAY, your AI assistant.'
      );
    });

    // Button should now show "Remembered"
    expect(await screen.findByText('Remembered')).toBeInTheDocument();
  });

  // ── MessageBubble tests ─────────────────────────────────────────

  it('MessageBubble renders user message content', async () => {
    const user = userEvent.setup();
    renderComponent();

    const textarea = screen.getByPlaceholderText(/Message/);
    await user.type(textarea, 'User typed this{enter}');

    await waitFor(() => {
      expect(screen.getByText('User typed this')).toBeInTheDocument();
    });
  });

  it('MessageBubble renders assistant response content', async () => {
    const user = userEvent.setup();
    renderComponent();

    const textarea = screen.getByPlaceholderText(/Message/);
    await user.type(textarea, 'Hi{enter}');

    await waitFor(() => {
      expect(screen.getByText('Hello! I am FRIDAY, your AI assistant.')).toBeInTheDocument();
    });
  });

  it('MessageBubble shows brain context popover when brain indicator clicked', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url === '/api/v1/chat/stream') {
        return Promise.resolve(
          createStreamResponse([
            {
              ...DEFAULT_DONE_EVENT,
              brainContext: {
                memoriesUsed: 1,
                knowledgeUsed: 1,
                contextSnippets: ['memory snippet'],
              },
            },
          ])
        );
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    });

    const user = userEvent.setup();
    renderComponent();

    await user.type(screen.getByPlaceholderText(/Message/), 'Hello{enter}');

    await waitFor(() => {
      expect(screen.getByTestId('brain-indicator-1')).toBeInTheDocument();
    });

    await user.click(screen.getByTestId('brain-indicator-1'));

    await waitFor(() => {
      expect(screen.getByTestId('brain-context-1')).toBeInTheDocument();
    });

    expect(screen.getByText('memory snippet')).toBeInTheDocument();
  });

  it('MessageBubble feedback buttons appear on assistant messages', async () => {
    const user = userEvent.setup();
    renderComponent();

    await user.type(screen.getByPlaceholderText(/Message/), 'Hello{enter}');

    await waitFor(() => {
      expect(screen.getByTestId('feedback-up-1')).toBeInTheDocument();
      expect(screen.getByTestId('feedback-down-1')).toBeInTheDocument();
    });
  });

  // ── Conversation management tests ──────────────────────────────

  it('New Chat button clears messages', async () => {
    const user = userEvent.setup();
    renderComponent();

    // Send a message first
    const textarea = screen.getByPlaceholderText(/Message/);
    await user.type(textarea, 'Hello!{enter}');

    await waitFor(() => {
      expect(screen.getByText('Hello!')).toBeInTheDocument();
    });

    // Open sidebar and click New Chat
    await user.click(screen.getByTestId('sidebar-toggle'));
    await user.click(screen.getByTestId('new-chat-btn'));

    // Messages should be cleared
    expect(screen.queryByText('Hello!')).not.toBeInTheDocument();
    expect(screen.getByText(/Start a conversation/)).toBeInTheDocument();
  });

  it('keeps the open conversation when another one is deleted', async () => {
    mockFetchConversations.mockResolvedValue({ conversations: [conv('A'), conv('B')], total: 2 });
    mockFetchConversation.mockImplementation((id) =>
      Promise.resolve({
        ...conv(id),
        messages: [{ role: 'user', content: `text of ${id}`, createdAt: 1 }],
      } as never)
    );
    mockDeleteConversation.mockResolvedValue(undefined as never);
    const user = userEvent.setup();
    renderComponent();
    await user.click(screen.getByTestId('sidebar-toggle'));
    await user.click(await screen.findByTestId('conversation-item-A'));
    expect(await screen.findByText('text of A')).toBeInTheDocument();

    await user.click(screen.getByTestId('sidebar-toggle'));
    mockFetchConversations.mockResolvedValue({ conversations: [conv('A')], total: 1 });
    await user.click(await screen.findByTestId('delete-btn-B'));
    await waitFor(() => {
      expect(screen.queryByTestId('conversation-item-B')).not.toBeInTheDocument();
    });
    expect(screen.getByText('text of A')).toBeInTheDocument();

    mockFetchConversations.mockResolvedValue({ conversations: [], total: 0 });
    await user.click(screen.getByTestId('delete-btn-A'));
    await waitFor(() => {
      expect(screen.queryByText('text of A')).not.toBeInTheDocument();
    });
  });

  it('starts a new chat when the remembered conversation no longer exists', async () => {
    localStorage.setItem('soul:chatConversationId', 'gone');
    mockFetchConversation.mockRejectedValue(
      Object.assign(new Error('Conversation not found'), { status: 404 })
    );
    renderComponent();
    await waitFor(() => {
      expect(localStorage.getItem('soul:chatConversationId')).toBeNull();
    });
    expect(await screen.findByText(/Start a conversation/)).toBeInTheDocument();
  });

  it('says that it loads a conversation, not that keys are missing', async () => {
    storeConversations({ A: ['text of A'] });
    let answer = () => {};
    const stored = mockFetchConversation.getMockImplementation()!;
    mockFetchConversation.mockImplementation(async (...args) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return stored(...args);
    });
    localStorage.setItem('soul:chatConversationId', 'A');
    renderComponent();
    const input = await screen.findByPlaceholderText('Loading the conversation...');
    expect(input).toBeDisabled();
    expect(screen.queryByPlaceholderText(/provider keys/)).not.toBeInTheDocument();

    answer();
    expect(await screen.findByText('text of A')).toBeInTheDocument();
    expect(input).toBeEnabled();
    expect(input).toHaveAttribute('placeholder', 'Message FRIDAY...');
  });

  it('keeps a remembered conversation that is not among the newest', async () => {
    storeConversations({ newer: ['hi'], old: ['an old question', 'an old answer'] });
    mockFetchConversations.mockResolvedValue({ conversations: [conv('newer')], total: 51 });
    localStorage.setItem('soul:chatConversationId', 'old');
    const user = userEvent.setup();
    renderComponent();
    await user.click(screen.getByTestId('sidebar-toggle'));
    expect(await screen.findByText('Title newer')).toBeInTheDocument();
    expect(await screen.findByText('an old question')).toBeInTheDocument();
    expect(localStorage.getItem('soul:chatConversationId')).toBe('old');
  });

  it('says so when the conversations cannot be loaded', async () => {
    mockFetchConversations.mockRejectedValue(new Error('Database not available'));
    const user = userEvent.setup();
    renderComponent();
    await user.click(screen.getByTestId('sidebar-toggle'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(screen.queryByText('No conversations yet')).not.toBeInTheDocument();
  });

  it('renames a conversation, and keeps the typed title when that is refused', async () => {
    storeConversations({ A: ['hi'] });
    mockRenameConversation.mockRejectedValueOnce(new Error('Conversation not found'));
    const user = userEvent.setup();
    renderComponent();
    await user.click(screen.getByTestId('sidebar-toggle'));
    await user.click(await screen.findByTestId('rename-btn-A'));
    const input = screen.getByTestId('rename-input');
    await user.clear(input);
    await user.type(input, 'Better title');
    await user.click(screen.getByRole('button', { name: 'Rename' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Conversation not found');
    expect(input).toHaveValue('Better title');

    mockRenameConversation.mockResolvedValue({ ...conv('A'), title: 'Better title' });
    mockFetchConversations.mockResolvedValue({
      conversations: [{ ...conv('A'), title: 'Better title' }],
      total: 1,
    });
    await user.type(input, '{Enter}');
    expect(await screen.findByText('Better title')).toBeInTheDocument();
    expect(mockRenameConversation).toHaveBeenLastCalledWith('A', 'Better title');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  // ── Branch and edit ────────────────────────────────────────────

  it('branches a conversation that is loaded in part at the place of the message', async () => {
    storeConversations({ A: ['q1', 'a1', 'q2', 'a2'], branch: ['q1', 'a1'] }, 1000);
    localStorage.setItem('soul:chatConversationId', 'A');
    mockBranchFromMessage.mockResolvedValue(conv('branch'));
    const user = userEvent.setup();
    renderComponent();
    expect(await screen.findByText('a2')).toBeInTheDocument();
    await user.click(screen.getByTestId('branch-msg-1'));
    await waitFor(() => {
      expect(screen.queryByText('a2')).not.toBeInTheDocument();
    });
    expect(mockBranchFromMessage.mock.calls).toEqual([['A', 1001]]);
    expect(await screen.findByText('a1')).toBeInTheDocument();
  });

  it('does not count a failure when it branches, and shows why a branch was refused', async () => {
    const stored = { A: ['q1', 'a1'] };
    storeConversations(stored);
    localStorage.setItem('soul:chatConversationId', 'A');
    mockFetch
      .mockResolvedValueOnce(
        createStreamResponse([{ type: 'error', message: 'ANTHROPIC_API_KEY is not set' }])
      )
      .mockResolvedValueOnce(createStreamResponse([{ ...DEFAULT_DONE_EVENT, content: 'a2' }]));
    mockBranchFromMessage.mockRejectedValue(new Error('Invalid message index: 3'));
    const user = userEvent.setup();
    renderComponent();
    expect(await screen.findByText('a1')).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/Message/), 'refused{enter}');
    expect(await screen.findByText('Error: ANTHROPIC_API_KEY is not set')).toBeInTheDocument();
    expect(screen.queryByTestId('branch-msg-3')).not.toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/Message/), 'q2{enter}');
    expect(await screen.findByText('a2')).toBeInTheDocument();

    stored.A.push('q2', 'a2');
    await user.click(screen.getByTestId('branch-msg-5'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid message index: 3');
    expect(mockBranchFromMessage.mock.calls).toEqual([['A', 3]]);
  });

  it('sends an edited message with the history before it only', async () => {
    storeConversations({ A: ['q1', 'a1', 'q2', 'a2'], branch: ['q1', 'a1'] });
    localStorage.setItem('soul:chatConversationId', 'A');
    mockBranchFromMessage.mockRejectedValueOnce(new Error('Database not available'));
    const user = userEvent.setup();
    renderComponent();
    await user.click(await screen.findByTestId('edit-msg-2'));
    const input = screen.getByPlaceholderText(/Message/);
    expect(input).toHaveValue('q2');
    await user.type(input, ' edited{enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(input).toHaveValue('q2 edited');
    expect(chatRequests()).toEqual([]);

    mockBranchFromMessage.mockResolvedValue(conv('branch'));
    await user.type(input, '{enter}');
    expect(await screen.findByText('Hello! I am FRIDAY, your AI assistant.')).toBeInTheDocument();
    expect(mockBranchFromMessage).toHaveBeenLastCalledWith('A', 1);
    expect(chatRequests()).toMatchObject([
      {
        message: 'q2 edited',
        conversationId: 'branch',
        history: [
          { role: 'user', content: 'q1' },
          { role: 'assistant', content: 'a1' },
        ],
      },
    ]);
    expect(screen.queryByText('a2')).not.toBeInTheDocument();
    expect(screen.queryByText(/Editing message/)).not.toBeInTheDocument();
    expect(input).toHaveValue('');
    expect(localStorage.getItem('soul:chatConversationId')).toBe('branch');
  });

  it('starts a new conversation when the first message is edited', async () => {
    storeConversations({ A: ['q1', 'a1'], 'conv-new': [] });
    localStorage.setItem('soul:chatConversationId', 'A');
    const user = userEvent.setup();
    renderComponent();
    await user.click(await screen.findByTestId('edit-msg-0'));
    await user.type(screen.getByPlaceholderText(/Message/), ' edited{enter}');
    expect(await screen.findByText('Hello! I am FRIDAY, your AI assistant.')).toBeInTheDocument();
    expect(mockBranchFromMessage).not.toHaveBeenCalled();
    expect(chatRequests()).toMatchObject([
      { message: 'q1 edited', conversationId: 'conv-new', history: [] },
    ]);
    expect(screen.queryByText('a1')).not.toBeInTheDocument();
  });

  // ── Remember and feedback ──────────────────────────────────────

  it('does not mark a message as remembered when the server refuses it', async () => {
    storeConversations({ A: ['q1', 'a long answer'] });
    localStorage.setItem('soul:chatConversationId', 'A');
    mockRememberChatMessage.mockRejectedValue(new Error('Content is too long'));
    const user = userEvent.setup();
    renderComponent();
    await user.click(await screen.findByTestId('remember-btn-1'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Content is too long');
    expect(screen.getByTestId('remember-btn-1')).toHaveTextContent('Remember');
    expect(screen.getByTestId('remember-btn-1')).toBeEnabled();
  });

  it('does not carry marks over to another conversation', async () => {
    storeConversations({ A: ['q1', 'a1'], B: ['q2', 'a2'] });
    localStorage.setItem('soul:chatConversationId', 'A');
    mockRememberChatMessage.mockResolvedValue({ memory: {} } as never);
    const user = userEvent.setup();
    renderComponent();
    await user.click(await screen.findByTestId('feedback-up-1'));
    await user.click(screen.getByTestId('remember-btn-1'));
    await user.click(screen.getByTestId('edit-msg-0'));
    await waitFor(() => {
      expect(screen.getByTestId('feedback-up-1')).toBeDisabled();
      expect(screen.getByTestId('remember-btn-1')).toBeDisabled();
    });
    expect(mockSubmitFeedback).toHaveBeenCalledWith('A', 'msg_1', 'positive');

    await user.click(screen.getByTestId('sidebar-toggle'));
    await user.click(await screen.findByTestId('conversation-item-B'));
    expect(await screen.findByText('a2')).toBeInTheDocument();
    expect(screen.getByTestId('feedback-up-1')).toBeEnabled();
    expect(screen.getByTestId('remember-btn-1')).toBeEnabled();
    expect(screen.queryByText(/Editing message/)).not.toBeInTheDocument();
  });

  // ── Strategy and model ─────────────────────────────────────────

  it('sends the chosen strategy', async () => {
    mockFetchStrategies.mockResolvedValue({
      items: [
        {
          id: 'chain-of-thought',
          name: 'Chain of Thought',
          slug: 'chain-of-thought',
          description: '',
          promptPrefix: 'Think step by step.',
          category: 'chain_of_thought',
          isBuiltin: true,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      total: 1,
    });
    const user = userEvent.setup();
    renderComponent();
    await user.click(screen.getByText('Strategy'));
    await user.click(await screen.findByText('Chain of Thought'));
    await user.type(screen.getByPlaceholderText(/Message/), 'Hello!{enter}');
    await waitFor(() => {
      expect(chatRequests()).toMatchObject([{ strategyId: 'chain-of-thought' }]);
    });
  });

  it("shows a personality's own model and leaves the stored default alone", async () => {
    mockFetchModelInfo.mockResolvedValue(createModelInfoResponse());
    mockFetchPersonalities.mockResolvedValue({
      personalities: [
        { ...defaultPersonality, defaultModel: { provider: 'ollama', model: 'llama3:8b' } },
      ],
    });
    renderComponent();
    expect(await screen.findByText('Using Model: ollama/llama3:8b')).toBeInTheDocument();
    expect(screen.getByTitle('ollama/llama3:8b')).toHaveTextContent('llama3:8b');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('shows "No conversations yet" when list is empty', async () => {
    const user = userEvent.setup();
    renderComponent();

    // Open sidebar
    await user.click(screen.getByTestId('sidebar-toggle'));

    await waitFor(() => {
      expect(screen.getByText('No conversations yet')).toBeInTheDocument();
    });
  });

  it('shows saved conversations text instead of session-only notice', () => {
    renderComponent();
    expect(screen.getByText('Conversations are automatically saved.')).toBeInTheDocument();
    expect(screen.queryByText(/session-only/)).not.toBeInTheDocument();
  });

  // ── Model display tests ────────────────────────────────────────

  it('model button shows current model name from fetchModelInfo', async () => {
    mockFetchModelInfo.mockResolvedValue(createModelInfoResponse());
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText(MODEL)).toBeInTheDocument();
    });
  });

  it('model button falls back to "Model" label when no model info is loaded', async () => {
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText('Model')).toBeInTheDocument();
    });
  });

  it('empty state shows Using Model text with provider/model from model-info cache', async () => {
    mockFetchModelInfo.mockResolvedValue(createModelInfoResponse());
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText(`Using Model: anthropic/${MODEL}`)).toBeInTheDocument();
    });
  });

  it('model button updates when the model-info cache entry is replaced (shared query key fix)', async () => {
    mockFetchModelInfo.mockResolvedValue(createModelInfoResponse());
    const { qc } = renderComponent();

    await waitFor(() => {
      expect(screen.getByText(MODEL)).toBeInTheDocument();
    });

    qc.setQueryData(
      ['model-info'],
      createModelInfoResponse({
        current: {
          provider: 'openai',
          model: 'gpt-4o',
          maxTokens: 4096,
          temperature: 0.7,
          localFirst: false,
        },
      })
    );

    await waitFor(() => {
      expect(screen.getByText('gpt-4o')).toBeInTheDocument();
    });

    expect(screen.queryByText(MODEL)).not.toBeInTheDocument();
  });

  // ── Memory toggle ──────────────────────────────────────────────

  it('memory toggle shows Memory On by default', () => {
    renderComponent();
    expect(screen.getByText('Memory On')).toBeInTheDocument();
  });

  it('memory toggle switches label to Memory Off when clicked', async () => {
    const user = userEvent.setup();
    renderComponent();

    await user.click(screen.getByText('Memory On'));

    expect(screen.getByText('Memory Off')).toBeInTheDocument();
    expect(screen.queryByText('Memory On')).not.toBeInTheDocument();
  });

  it('memory toggle switches back to Memory On when clicked again', async () => {
    const user = userEvent.setup();
    renderComponent();

    await user.click(screen.getByText('Memory On'));
    await user.click(screen.getByText('Memory Off'));

    expect(screen.getByText('Memory On')).toBeInTheDocument();
  });

  it('memory toggle button passes memoryEnabled to useChat (off → message omits memory)', async () => {
    const user = userEvent.setup();
    renderComponent();

    // Turn memory off
    await user.click(screen.getByText('Memory On'));
    expect(screen.getByText('Memory Off')).toBeInTheDocument();

    // Send a message and verify memoryEnabled=false is forwarded
    const textarea = screen.getByPlaceholderText(/Message/);
    await user.type(textarea, 'No memory!{enter}');

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/v1/chat/stream',
        expect.objectContaining({ method: 'POST' })
      );
    });
    const streamCall = mockFetch.mock.calls.find(
      (c: unknown[]) => (c[0] as string) === '/api/v1/chat/stream'
    )!;
    const body = JSON.parse(streamCall[1].body);
    expect(body.memoryEnabled).toBe(false);
  });
});
