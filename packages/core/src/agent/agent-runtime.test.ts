/**
 * The runtime and its HTTP routes, with stand-ins for the modules that need a database.
 * agent-runtime-db.test.ts starts the real ones.
 */

import type { Personality } from '@secureyeoman/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RBAC } from '../security/rbac.js';
import { localServer, parentAuth, type LocalServer } from './__tests__/local-server.js';

const mocks = vi.hoisted(() => ({
  chat: vi.fn(),
  closePool: vi.fn(async () => undefined),
  stopHeartbeat: vi.fn(async () => undefined),
  startSoul: vi.fn(async () => undefined),
  database: 'closed' as 'closed' | 'empty' | 'migrated',
}));

const PERSONALITIES = [
  { id: 'p1', name: 'FRIDAY' },
  { id: 'p2', name: 'T.Ron' },
] as Personality[];

vi.mock('../config/loader.js', () => ({
  loadConfig: () => ({
    gateway: { port: 0, host: '127.0.0.1' },
    core: { database: { host: 'db', database: 'agent' } },
    model: { provider: 'openai', model: 'stub' },
    soul: {},
    security: {},
    a2a: { enabled: true },
  }),
  getSecret: () => undefined,
}));
vi.mock('../logging/logger.js', () => {
  const logger = { info() {}, debug() {}, warn() {}, error() {}, child: () => logger };
  return { initializeLogger: () => logger, getLogger: () => logger };
});
vi.mock('../storage/pg-pool.js', () => ({
  initPoolFromConfig: () => {
    mocks.database = 'empty';
  },
  closePool: mocks.closePool,
}));
vi.mock('../storage/migrations/runner.js', () => ({
  runMigrations: async () => {
    if (mocks.database === 'empty') mocks.database = 'migrated';
  },
}));
vi.mock('../a2a/storage.js', () => ({ A2AStorage: class {} }));
vi.mock('../a2a/manager.js', () => ({
  A2AManager: class {
    initialize = async () => undefined;
    cleanup = mocks.stopHeartbeat;
  },
}));
const lifecycle = { init: async () => undefined, cleanup: async () => undefined };
vi.mock('../modules/security-module.js', () => ({
  // As the real one: it reads its tables, and the roles and the rate limiter come with the last step
  SecurityModule: class {
    init = lifecycle.init;
    cleanup = lifecycle.cleanup;
    initEarly = async () => {
      if (mocks.database !== 'migrated') throw new Error(`the database is ${mocks.database}`);
    };
    rbac: RBAC | null = null;
    initCore = async () => {
      this.rbac = new RBAC();
    };
    getRBAC = () => this.rbac;
    getRateLimiter = () => this.rbac && {};
  },
}));
vi.mock('../modules/auth-module.js', () => ({
  AuthModule: class {
    init = lifecycle.init;
    cleanup = lifecycle.cleanup;
  },
}));
vi.mock('../modules/ai-module.js', () => ({
  AIModule: class {
    init = lifecycle.init;
    cleanup = lifecycle.cleanup;
    getAIClient = () => ({ chat: mocks.chat });
  },
}));
vi.mock('../modules/soul-module.js', () => ({
  SoulModule: class {
    init = lifecycle.init;
    cleanup = lifecycle.cleanup;
    initCore = mocks.startSoul;
    getSpiritManager = () => ({});
    getSoulManager = () => ({
      getActivePersonality: async () => PERSONALITIES[0],
      listPersonalities: async () => ({ personalities: PERSONALITIES }),
      composeSoulPrompt: async (message: string, id: string) => `the soul of ${id} for ${message}`,
    });
  },
}));

import { AgentRuntime, createAgentRuntime, type AgentRuntimeOptions } from './agent-runtime.js';

let runtime: AgentRuntime | undefined;
let parent: LocalServer | undefined;

beforeEach(() => {
  mocks.chat.mockReset().mockResolvedValue({ content: 'Hello!', model: 'stub', usage: {} });
  mocks.database = 'closed';
  for (const name of ['PARENT_URL', 'AGENT_TOKEN', 'AGENT_API_TOKEN', 'AGENT_URL', 'AGENT_TAGS']) {
    vi.stubEnv(`SECUREYEOMAN_${name}`, undefined);
  }
});
afterEach(async () => {
  await runtime?.shutdown();
  await parent?.close();
  runtime = parent = undefined;
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

const agentUrl = () => `http://127.0.0.1:${runtime!.getConfig()!.gateway.port}`;

const start = async (options: AgentRuntimeOptions = {}) => {
  runtime = await createAgentRuntime(options);
};

/** Status and body of the answer to a request. */
async function send(route: string, body?: unknown, headers: Record<string, string> = {}) {
  const [method, path] = route.split(' ');
  const response = await fetch(agentUrl() + path, {
    method,
    headers,
    body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
}
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const chat = (headers?: Record<string, string>) =>
  send('POST /api/v1/agent/chat', { message: 'hi' }, headers);

describe('start', () => {
  it('answers on a free port when it is told port 0', async () => {
    await start({ port: 0 });
    expect(runtime!.getConfig()!.gateway.port).toBeGreaterThan(0);
    const { status, body } = await send('GET /health');
    expect(status).toBe(200);
    expect(body).toMatchObject({ status: 'ok', mode: 'agent', personality: 'FRIDAY' });
  });

  it('takes the personality with the given name', async () => {
    await start({ personality: 't.ron' });
    expect((await send('GET /api/v1/agent/personality')).body.personality).toBe('T.Ron');
    await chat();
    expect(mocks.chat.mock.lastCall![0].messages[0].content).toBe('the soul of p2 for hi');
  });

  it('refuses the name of no personality, and leaves nothing running', async () => {
    await expect(createAgentRuntime({ personality: 'nobody' })).rejects.toThrow('FRIDAY, T.Ron');
    expect(mocks.closePool).toHaveBeenCalledOnce();
  });

  it('stops the heartbeat when it cannot listen', async () => {
    await start();
    const { port } = runtime!.getConfig()!.gateway;
    await expect(createAgentRuntime({ port })).rejects.toThrow('EADDRINUSE');
    expect(mocks.stopHeartbeat).toHaveBeenCalledOnce();
  });

  it.each(['0.0.0.0', '::', '192.0.2.1'])(
    'refuses to serve everyone who reaches %s without a token',
    async (host) => {
      await expect(createAgentRuntime({ host })).rejects.toThrow('SECUREYEOMAN_AGENT_API_TOKEN');
      vi.stubEnv('SECUREYEOMAN_AGENT_API_TOKEN', '');
      await expect(createAgentRuntime({ host })).rejects.toThrow('SECUREYEOMAN_AGENT_API_TOKEN');
    }
  );
});

const PROTECTED = [
  'POST /api/v1/agent/chat',
  'POST /api/v1/agent/knowledge',
  'GET /api/v1/agent/models',
  'GET /api/v1/agent/personality',
  'POST /api/v1/a2a/receive',
  'GET /api/v1/a2a/capabilities',
];
const bodyFor = (route: string) => (route.startsWith('POST') ? {} : undefined);

describe('who may call', () => {
  it('is whoever has the token of the agent', async () => {
    vi.stubEnv('SECUREYEOMAN_AGENT_API_TOKEN', 'the token');
    await start({ host: '0.0.0.0' });
    for (const route of PROTECTED) {
      for (const headers of [{}, bearer(''), bearer('the toke'), bearer('the token2')]) {
        expect((await send(route, bodyFor(route), headers)).status, route).toBe(401);
      }
      expect((await send(route, bodyFor(route), bearer('the token'))).status, route).not.toBe(401);
    }
    expect(mocks.chat).not.toHaveBeenCalled();
    expect((await chat(bearer('the token'))).body.response).toBe('Hello!');
  });

  it('is every program of this machine without a token, but no web page', async () => {
    await start();
    expect((await chat()).status).toBe(200);
    expect((await chat({ Origin: 'https://example.com' })).status).toBe(403);
    expect(mocks.chat).toHaveBeenCalledOnce();
  });

  it.each(['gateway', 'sy-core'] as const)(
    'is a user of the parent (%s) who may do it there',
    async (kind) => {
      parent = await localServer(parentAuth(kind));
      await start({
        host: '0.0.0.0',
        parentUrl: parent.url,
        registrationToken: 'sck_operator',
        apiToken: 'the token',
      });
      expect((await chat(bearer('sck_operator'))).status).toBe(200);
      expect((await chat(bearer('a.jwt'))).status).toBe(200);
      expect((await chat(bearer('the token'))).status).toBe(200);
      expect((await chat(bearer('sck_nope'))).status).toBe(401);
      expect((await chat()).status).toBe(401);
      // A viewer cannot chat, nor can a key that is limited to other things.
      expect((await chat(bearer('sck_viewer'))).status).toBe(403);
      expect((await chat(bearer('sck_scoped'))).status).toBe(403);
      const models = await send('GET /api/v1/agent/models', undefined, bearer('sck_scoped'));
      expect(models.status).toBe(403);
      expect(mocks.chat).toHaveBeenCalledTimes(3);
    }
  );

  it('cannot be told while the parent does not answer', async () => {
    await start({ host: '0.0.0.0', parentUrl: 'http://127.0.0.1:1' });
    const { status, body } = await chat(bearer('a.jwt'));
    expect(status).toBe(503);
    expect(body.error).toContain('could not be checked');
  });
});

describe('routes', () => {
  it('chats', async () => {
    await start();
    const { status, body } = await send('POST /api/v1/agent/chat', {
      message: 'hi',
      conversationId: 'c1',
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({ response: 'Hello!', conversationId: 'c1', model: 'stub' });
    expect(mocks.chat.mock.lastCall![0].messages).toEqual([
      { role: 'system', content: 'the soul of p1 for hi' },
      { role: 'user', content: 'hi' },
    ]);
  });

  it('says what is wrong with a request', async () => {
    await start();
    const route = 'POST /api/v1/agent/chat';
    expect((await send(route, {})).body.error).toBe('message is required');
    for (const body of ['{', '', 'null', '"x"']) expect((await send(route, body)).status).toBe(400);
    expect((await send(route, { message: 'x'.repeat(3_000_000) })).status).toBe(413);
    expect((await send('GET /api/v1/agent/chat')).status).toBe(404);
    mocks.chat.mockRejectedValueOnce(new Error('the provider is down'));
    expect(await chat()).toEqual({ status: 500, body: { error: 'the provider is down' } });
  });

  it('asks the parent for knowledge', async () => {
    let refuses = false;
    const found = { memories: [], knowledge: [{ id: 'k', content: 'c', source: 's' }] };
    parent = await localServer(
      parentAuth('sy-core', () => (refuses ? Response.json({}, { status: 403 }) : found))
    );
    await start({ parentUrl: parent.url, registrationToken: 'sck_operator' });
    const ask = (body: object) => send('POST /api/v1/agent/knowledge', body, bearer('sck_viewer'));
    expect((await ask({ query: 'q' })).body.results).toMatchObject([{ content: 'c' }]);
    for (const body of [{}, { query: 'q', limit: 'x' }, { query: 'q', types: 'semantic' }]) {
      expect((await ask(body)).status).toBe(400);
    }
    refuses = true;
    expect((await ask({ query: 'q' })).status).toBe(502);
  });

  it('has no knowledge without a parent', async () => {
    await start();
    expect((await send('POST /api/v1/agent/knowledge', { query: 'q' })).status).toBe(503);
  });

  it('answers a heartbeat of the parent, which has no token, and claims no task done', async () => {
    await start({ host: '0.0.0.0', apiToken: 't' });
    const receive = (type: string, headers?: Record<string, string>) =>
      send('POST /api/v1/a2a/receive', { type }, headers);
    expect((await receive('a2a:heartbeat')).status).toBe(200);
    expect((await receive('a2a:delegate')).status).toBe(401);
    expect((await receive('a2a:delegate', bearer('t'))).status).toBe(501);
    expect((await receive('a2a:capability-query', bearer('t'))).status).toBe(200);
  });
});

describe('registration', () => {
  it('registers the running agent, also from a runtime that was not started', async () => {
    await start({ port: 0 });
    const { port } = runtime!.getConfig()!.gateway;
    parent = await localServer(({ body }) => ({ peer: { ...body, status: 'unknown' } }));
    const registration = await runtime!.registerWithParent(parent.url, 'sck_operator');
    expect(registration).toMatchObject({ url: `http://127.0.0.1:${port}` });
    // As "agent register" can, whatever the port of the agent is
    const other = new AgentRuntime({ port });
    expect(await other.registerWithParent(parent.url, 'sck_operator')).toEqual(registration);
    expect(parent.requests.map((r) => r.route)).toEqual(
      Array(2).fill('POST /api/v1/a2a/peers/local')
    );
  });

  it('gives a parent elsewhere the address that the operator set', async () => {
    vi.stubEnv('SECUREYEOMAN_AGENT_URL', 'http://agent.test:8099');
    parent = await localServer(({ body }) => ({ peer: { ...body, id: 'x', status: 'online' } }));
    expect(await new AgentRuntime().registerWithParent(parent.url)).toMatchObject({
      url: 'http://agent.test:8099',
    });
    expect(parent.requests[0]!.route).toBe('POST /api/v1/a2a/peers');
  });
});

describe('capabilities', () => {
  it('describes this machine, also before the start', () => {
    vi.stubEnv('SECUREYEOMAN_AGENT_TAGS', 'lab, gpu-box');
    const caps = new AgentRuntime({ personality: 'FRIDAY' }).getCapabilities();
    expect(caps).toMatchObject({ mode: 'agent', personality: null });
    expect(caps.nodeId).toHaveLength(16);
    expect(caps.totalMemoryMb).toBeGreaterThan(0);
    expect(caps.tags).toEqual(expect.arrayContaining(['agent', 'lab', 'gpu-box']));
  });
});

describe('shutdown', () => {
  it('lets a request under way end first', async () => {
    let finish!: () => void;
    mocks.chat.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => {
            expect(mocks.closePool).not.toHaveBeenCalled();
            resolve({ content: 'late', model: 'stub', usage: {} });
          };
        })
    );
    await start();
    const answer = chat();
    await vi.waitFor(() => {
      expect(finish).toBeDefined();
    });
    const stopped = runtime!.shutdown();
    finish();
    expect((await answer).body.response).toBe('late');
    const answered = performance.now();
    await stopped;
    // Not only when the caller lets go of the connection
    expect(performance.now() - answered).toBeLessThan(1_000);
    await runtime!.shutdown();
    expect(mocks.closePool).toHaveBeenCalledOnce();
  });

  it('does not wait for an answer that takes too long', async () => {
    mocks.chat.mockImplementationOnce(() => new Promise(() => undefined));
    await start();
    const cutOff = expect(chat()).rejects.toThrow();
    await vi.waitFor(() => {
      expect(mocks.chat).toHaveBeenCalled();
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stopped = runtime!.shutdown();
    // Docker kills whatever takes 10 s.
    vi.advanceTimersByTime(9_000);
    vi.useRealTimers();
    await stopped;
    await cutOff;
  });
});
