import { hostname } from 'node:os';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerA2ARoutes } from '../../a2a/a2a-routes.js';
import type { A2AManager } from '../../a2a/manager.js';
import { gatewayError, runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import { agentCommand } from './agent.js';

const runtime = vi.hoisted(() => ({
  options: vi.fn(),
  initialize: vi.fn(async () => undefined),
  shutdown: vi.fn(async () => undefined),
}));
// The real one, but it opens no database and no port.
vi.mock('../../agent/agent-runtime.js', async (original) => {
  const { AgentRuntime } = await original<typeof import('../../agent/agent-runtime.js')>();
  return {
    AgentRuntime: class extends AgentRuntime {
      constructor(options?: ConstructorParameters<typeof AgentRuntime>[0]) {
        super(options);
        runtime.options(options);
      }
      override initialize = runtime.initialize;
      override shutdown = runtime.shutdown;
    },
  };
});

const addTrustedLocalPeer = vi.fn(async (peer: { id: string; url: string; name: string }) => peer);
let parent: Answer;

beforeEach(async () => {
  vi.clearAllMocks();
  for (const name of ['PARENT_URL', 'AGENT_TOKEN', 'AGENT_URL', 'TOKEN']) {
    vi.stubEnv(`SECUREYEOMAN_${name}`, undefined);
  }
  const app = Fastify();
  registerA2ARoutes(app, { a2aManager: { addTrustedLocalPeer } as unknown as A2AManager });
  // What the running agent says of itself.
  app.get('/.well-known/a2a-agent', () => ({ id: 'peer-1', name: 'my-agent', publicKey: '' }));
  await app.ready();
  parent = servedBy(app);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const agent = (...argv: string[]) => runCommand(agentCommand, argv, parent);

/** Runs "agent start" until it says `shown`, and stops it as Ctrl+C does. */
async function start(shown: string, ...argv: string[]) {
  const before = process.listeners('SIGINT');
  const running = agent('start', ...argv);
  const stop = await vi.waitFor(() => {
    const [listener] = process.listeners('SIGINT').filter((l) => !before.includes(l));
    expect(listener).toBeDefined();
    return listener!;
  });
  stop('SIGINT');
  const result = await running;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.removeListener(signal, process.listeners(signal).at(-1)!);
  }
  expect(result.out + result.err).toContain(shown);
  return result;
}

describe('agent', () => {
  it.each([[], ['--help'], ['-h']])('shows help (%#)', async (...argv) => {
    const { code, out } = await agent(...argv);
    expect(code).toBe(0);
    expect(out).toContain('Usage: secureyeoman agent');
    expect(out).toContain('SECUREYEOMAN_AGENT_TOKEN');
  });

  it('refuses an unknown subcommand', async () => {
    const { code, err } = await agent('nope');
    expect(code).toBe(1);
    expect(err).toContain('Unknown agent subcommand: nope');
  });

  it('shows the capabilities of this machine', async () => {
    const { code, out } = await agent('status');
    expect(code).toBe(0);
    expect(out).toContain(hostname());
    expect(out).toMatch(/Memory: +\d+ MB/);
    expect(out).toMatch(/Tags: +agent, /);
  });

  describe('register', () => {
    it('needs a parent and a valid port', async () => {
      expect(await agent('register')).toMatchObject({
        code: 1,
        err: expect.stringContaining('--parent <url> is required'),
      });
      for (const command of [['register', '--parent', 'http://localhost:3999'], ['start']]) {
        const { code, err, requests } = await agent(...command, '--port', 'x');
        expect(code).toBe(1);
        expect(err).toContain('--port must be a number');
        expect(requests).toEqual([]);
      }
      expect(runtime.options).not.toHaveBeenCalled();
    });

    it('registers the running agent, without starting another one', async () => {
      const { code, out, requests } = await agent('register', '--parent', 'http://localhost:3999/');
      expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        'GET /.well-known/a2a-agent',
        'POST /api/v1/a2a/peers/local',
      ]);
      expect(addTrustedLocalPeer).toHaveBeenCalledWith({
        id: 'peer-1',
        name: 'my-agent',
        url: 'http://127.0.0.1:8099',
      });
      expect(code).toBe(0);
      expect(out).toContain('Peer ID: peer-1');
      expect(runtime.initialize).not.toHaveBeenCalled();

      await agent('register', '--parent', 'http://localhost:3999', '-p', '9000', '-H', 'localhost');
      expect(addTrustedLocalPeer).toHaveBeenLastCalledWith(
        expect.objectContaining({ url: 'http://localhost:9000' })
      );
    });

    it('sends the token', async () => {
      const argv = ['register', '--parent', 'http://localhost:3999'];
      expect((await agent(...argv, '--token', 'jwt')).requests[1]!.headers.Authorization).toBe(
        'Bearer jwt'
      );
      vi.stubEnv('SECUREYEOMAN_AGENT_TOKEN', 'sck_1');
      expect((await agent(...argv)).requests[1]!.headers['X-API-Key']).toBe('sck_1');
    });

    it('shows why it failed', async () => {
      const register = (answer: Answer) =>
        runCommand(agentCommand, ['register', '--parent', 'http://localhost:3999'], answer);
      const refused = await register((request) =>
        request.path.startsWith('/api')
          ? gatewayError(401, 'Unauthorized', 'Missing authentication credentials')
          : parent(request)
      );
      expect(refused.code).toBe(1);
      expect(refused.err).toContain('Registration failed: the parent refused');
      expect(refused.err).toContain('Missing authentication credentials');
      const remote = await agent('register', '--parent', 'http://sy.test');
      expect(remote).toMatchObject({ code: 1, requests: [] });
      expect(remote.err).toContain('Set SECUREYEOMAN_AGENT_URL to an address');
      const unreachable = await register((request) => {
        if (!request.path.startsWith('/api')) return parent(request);
        const cause = new Error('getaddrinfo ENOTFOUND sy');
        throw new TypeError('fetch failed', { cause });
      });
      expect(unreachable.code).toBe(1);
      expect(unreachable.err).toBe('Registration failed: getaddrinfo ENOTFOUND sy\n');
    });
  });

  describe('start', () => {
    it('starts the runtime and stops it on a signal', async () => {
      const { code, out, requests } = await start(
        'Agent shutdown complete',
        '--port',
        '9000',
        '--personality',
        'FRIDAY'
      );
      expect(code).toBe(0);
      expect(runtime.options).toHaveBeenCalledWith(
        expect.objectContaining({ port: 9000, host: '0.0.0.0', personality: 'FRIDAY' })
      );
      expect(out).toContain('http://0.0.0.0:9000/health');
      expect(requests).toEqual([]);
    });

    it('registers itself with an address that the parent accepts', async () => {
      vi.stubEnv('SECUREYEOMAN_PARENT_URL', 'http://localhost:3999');
      await start('Registered with parent: http://localhost:3999 (peer: peer-1)');
      expect(addTrustedLocalPeer).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'http://127.0.0.1:8099' })
      );
      // It runs on without the parent.
      parent = () => gatewayError(403, 'Forbidden', 'Not allowed');
      const { code } = await start('Failed to register with parent http://localhost:3999');
      expect(code).toBe(0);
    });

    it('ends what it has started when the start fails', async () => {
      runtime.initialize.mockRejectedValueOnce(new Error('no database'));
      const { code, err } = await agent('start');
      expect(code).toBe(1);
      expect(err).toBe('Failed to start agent runtime: no database\n');
      expect(runtime.shutdown).toHaveBeenCalledOnce();
    });
  });
});
