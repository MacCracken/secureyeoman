import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { registerA2ARoutes } from './a2a-routes.js';
import type { A2AManager } from './manager.js';

// ── Mock data ────────────────────────────────────────────────────────

const PEER = {
  id: 'peer-1',
  name: 'Test Peer',
  url: 'https://peer.example.com',
  publicKey: 'pk-abc',
  trustLevel: 'untrusted',
  capabilities: [],
  lastSeen: 1000,
  status: 'online',
};

const MESSAGE = {
  id: 'msg-1',
  type: 'a2a:delegate',
  fromPeerId: 'local',
  toPeerId: 'peer-1',
  payload: { task: 'do something' },
  timestamp: 1000,
};

function makeMockManager(overrides?: Partial<A2AManager>): A2AManager {
  return {
    listPeers: vi.fn().mockResolvedValue({ peers: [PEER], total: 1 }),
    addPeer: vi.fn().mockResolvedValue(PEER),
    removePeer: vi.fn().mockResolvedValue(true),
    updateTrust: vi.fn().mockResolvedValue(PEER),
    discover: vi.fn().mockResolvedValue([PEER]),
    getLocalCapabilities: vi
      .fn()
      .mockReturnValue([{ name: 'chat', description: 'Chat', version: '1.0' }]),
    delegate: vi.fn().mockResolvedValue(MESSAGE),
    getMessageHistory: vi.fn().mockResolvedValue({ messages: [MESSAGE], total: 1 }),
    getConfig: vi.fn().mockReturnValue({ enabled: true }),
    ...overrides,
  } as unknown as A2AManager;
}

function buildApp(overrides?: Partial<A2AManager>) {
  const app = Fastify();
  registerA2ARoutes(app, { a2aManager: makeMockManager(overrides) });
  return app;
}

// ── Tests ────────────────────────────────────────────────────────────

describe('GET /api/v1/a2a/peers', () => {
  it('returns list of peers', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/a2a/peers' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.peers).toHaveLength(1);
    expect(body.peers[0].id).toBe('peer-1');
  });
});

describe('POST /api/v1/a2a/peers', () => {
  it('adds a peer and returns 201', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a/peers',
      payload: { url: 'https://peer.example.com', name: 'Test Peer' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().peer.id).toBe('peer-1');
  });

  it('returns 400 when addPeer throws', async () => {
    const app = buildApp({ addPeer: vi.fn().mockRejectedValue(new Error('unreachable')) });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a/peers',
      payload: { url: 'https://bad.example.com' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('DELETE /api/v1/a2a/peers/:id', () => {
  it('removes peer and returns 204', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/a2a/peers/peer-1' });
    expect(res.statusCode).toBe(204);
  });

  it('returns 404 when peer not found', async () => {
    const app = buildApp({ removePeer: vi.fn().mockResolvedValue(false) });
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/a2a/peers/missing' });
    expect(res.statusCode).toBe(404);
  });
});

describe('PUT /api/v1/a2a/peers/:id/trust', () => {
  it.each(['trustLevel', 'level'])('sets the trust level sent as %s', async (field) => {
    const updateTrust = vi.fn().mockResolvedValue(PEER);
    const res = await buildApp({ updateTrust }).inject({
      method: 'PUT',
      url: '/api/v1/a2a/peers/peer-1/trust',
      payload: { [field]: 'trusted' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().peer.id).toBe('peer-1');
    expect(updateTrust).toHaveBeenCalledWith('peer-1', 'trusted');
  });

  it('returns 404 when peer not found', async () => {
    const app = buildApp({ updateTrust: vi.fn().mockResolvedValue(null) });
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/a2a/peers/missing/trust',
      payload: { trustLevel: 'verified' },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /api/v1/a2a/discover', () => {
  it('returns discovered peers', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/a2a/discover' });
    expect(res.statusCode).toBe(200);
    expect(res.json().discovered).toHaveLength(1);
  });
});

describe('GET /api/v1/a2a/capabilities', () => {
  it('returns local capabilities', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/a2a/capabilities' });
    expect(res.statusCode).toBe(200);
    expect(res.json().capabilities).toHaveLength(1);
  });
});

describe('POST /api/v1/a2a/delegate', () => {
  it('delegates task and returns 201', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a/delegate',
      payload: { peerId: 'peer-1', task: 'do something' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().message.id).toBe('msg-1');
  });

  it('returns 404 when peer not found or unreachable', async () => {
    const app = buildApp({ delegate: vi.fn().mockResolvedValue(null) });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a/delegate',
      payload: { peerId: 'missing', task: 'do something' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('returns 400 on delegation error', async () => {
    const app = buildApp({ delegate: vi.fn().mockRejectedValue(new Error('trust error')) });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a/delegate',
      payload: { peerId: 'peer-1', task: 'do something' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('GET /api/v1/a2a/messages', () => {
  it('returns message history', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/a2a/messages' });
    expect(res.statusCode).toBe(200);
    expect(res.json().messages).toHaveLength(1);
  });
});

describe('GET /api/v1/a2a/config', () => {
  it('returns A2A config', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/a2a/config' });
    expect(res.statusCode).toBe(200);
    expect(res.json().config.enabled).toBe(true);
  });
});

describe('POST /api/v1/a2a/peers/local', () => {
  const register = (url: string, addTrustedLocalPeer = vi.fn().mockResolvedValue(PEER)) =>
    buildApp({ addTrustedLocalPeer })
      .inject({
        method: 'POST',
        url: '/api/v1/a2a/peers/local',
        payload: { url, name: 'agent' },
      })
      .then(({ statusCode }) => ({ statusCode, calls: addTrustedLocalPeer.mock.calls.length }));

  it.each(['http://localhost:8099', 'http://127.0.0.1:8099', 'http://[::1]:8099'])(
    'takes %s',
    async (url) => {
      expect(await register(url)).toEqual({ statusCode: 201, calls: 1 });
    }
  );

  it.each([
    'http://0.0.0.0:8099',
    'http://10.0.0.1:8099',
    'http://sy-agent:8099',
    'http://localhost.example.com',
    'http://127.0.0.1@example.com',
    'nonsense',
  ])('refuses %s', async (url) => {
    expect(await register(url)).toEqual({ statusCode: 400, calls: 0 });
  });
});

describe('a body that lacks something', () => {
  it.each([
    ['POST', '/peers', { name: 'x' }, 'url'],
    ['POST', '/peers/local', { url: 'http://localhost:1' }, 'name'],
    ['PUT', '/peers/peer-1/trust', {}, 'trustLevel'],
    ['PUT', '/peers/peer-1/trust', { trustLevel: 'bogus' }, 'trustLevel'],
    ['POST', '/delegate', { peerId: 'peer-1' }, 'task'],
    ['POST', '/receive', undefined, 'body'],
  ] as const)('%s %s %j is refused with its name', async (method, path, payload, name) => {
    const response = await buildApp().inject({ method, url: `/api/v1/a2a${path}`, payload });
    expect(response.statusCode).toBe(400);
    expect(response.json().message).toContain(name);
  });
});

describe('POST /api/v1/a2a/receive', () => {
  const receive = (type: string) =>
    buildApp().inject({
      method: 'POST',
      url: '/api/v1/a2a/receive',
      payload: { ...MESSAGE, type },
    });

  it('answers a heartbeat', async () => {
    expect((await receive('a2a:heartbeat')).statusCode).toBe(202);
  });

  it('does not say that it took on a task that nothing here carries out', async () => {
    const response = await receive('a2a:delegate');
    expect(response.statusCode).toBe(501);
    expect(response.json().message).toContain('does not carry out delegated tasks');
  });
});
