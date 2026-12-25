import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { registerConversationRoutes } from './conversation-routes.js';
import type { ConversationStorage } from './conversation-storage.js';

// ── Mock data ────────────────────────────────────────────────────────

const CONVERSATION = {
  id: 'conv-1',
  title: 'My Conversation',
  personalityId: null,
  createdAt: 1000,
  updatedAt: 1000,
};

const MESSAGE = {
  id: 'msg-1',
  conversationId: 'conv-1',
  role: 'user',
  content: 'Hello',
  createdAt: 1000,
};

function makeMockStorage(overrides?: Partial<ConversationStorage>): ConversationStorage {
  return {
    listConversations: vi.fn().mockResolvedValue({ conversations: [CONVERSATION], total: 1 }),
    createConversation: vi.fn().mockResolvedValue(CONVERSATION),
    getConversation: vi.fn().mockResolvedValue(CONVERSATION),
    updateConversation: vi.fn().mockResolvedValue(CONVERSATION),
    deleteConversation: vi.fn().mockResolvedValue(true),
    getMessages: vi.fn().mockResolvedValue([MESSAGE]),
    ...overrides,
  } as unknown as ConversationStorage;
}

function buildApp(storageOverrides?: Partial<ConversationStorage>) {
  const app = Fastify();
  registerConversationRoutes(app, { conversationStorage: makeMockStorage(storageOverrides) });
  return app;
}

// ── Tests ────────────────────────────────────────────────────────────

describe('GET /api/v1/conversations', () => {
  it('lists conversations', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/conversations' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.conversations).toHaveLength(1);
  });

  it('passes limit and offset query params', async () => {
    const storage = makeMockStorage();
    const app = Fastify();
    registerConversationRoutes(app, { conversationStorage: storage });
    await app.inject({ method: 'GET', url: '/api/v1/conversations?limit=10&offset=5' });
    expect(storage.listConversations).toHaveBeenCalledWith({
      limit: 10,
      offset: 5,
      personalityId: undefined,
    });
  });

  it('passes personalityId filter to storage', async () => {
    const storage = makeMockStorage();
    const app = Fastify();
    registerConversationRoutes(app, { conversationStorage: storage });
    await app.inject({
      method: 'GET',
      url: '/api/v1/conversations?personalityId=p-friday',
    });
    expect(storage.listConversations).toHaveBeenCalledWith(
      expect.objectContaining({ personalityId: 'p-friday' })
    );
  });
});

describe('POST /api/v1/conversations', () => {
  it('creates a new conversation', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      payload: { title: 'New Chat' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().title).toBe('My Conversation');
  });

  it('returns 400 when title is missing', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 when title is blank', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      payload: { title: '   ' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('GET /api/v1/conversations/:id', () => {
  it('returns conversation with messages', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/conversations/conv-1' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.id).toBe('conv-1');
    expect(body.messages).toHaveLength(1);
  });

  it('returns 404 when not found', async () => {
    const app = buildApp({ getConversation: vi.fn().mockResolvedValue(null) });
    const res = await app.inject({ method: 'GET', url: '/api/v1/conversations/missing' });
    expect(res.statusCode).toBe(404);
  });
});

describe('PUT /api/v1/conversations/:id', () => {
  it('updates conversation title', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/conversations/conv-1',
      payload: { title: 'Renamed Chat' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('returns 400 when title is missing', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/conversations/conv-1',
      payload: { title: '' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 404 when storage throws', async () => {
    const app = buildApp({
      updateConversation: vi.fn().mockRejectedValue(new Error('not found')),
    });
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/conversations/missing',
      payload: { title: 'New title' },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('DELETE /api/v1/conversations/:id', () => {
  it('deletes conversation and returns 204', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/conversations/conv-1' });
    expect(res.statusCode).toBe(204);
  });

  it('returns 404 when conversation not found', async () => {
    const app = buildApp({ deleteConversation: vi.fn().mockResolvedValue(false) });
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/conversations/missing' });
    expect(res.statusCode).toBe(404);
  });
});

describe('compression routes', () => {
  it.each([
    ['GET', 'history'],
    ['POST', 'seal-topic'],
    ['GET', 'compressed-context'],
  ] as const)('%s /%s says that conversations are not compressed', async (method, path) => {
    const res = await buildApp().inject({ method, url: `/api/v1/conversations/conv-1/${path}` });
    expect(res.statusCode).toBe(501);
    expect(res.json().message).toContain('does not compress');
  });
});
