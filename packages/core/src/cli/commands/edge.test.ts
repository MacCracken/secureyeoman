import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { edgeCommand } from './edge.js';
import type { CommandContext } from '../router.js';

const { created, initialize, shutdown, registerWithParent } = vi.hoisted(() => ({
  created: vi.fn(),
  initialize: vi.fn(),
  shutdown: vi.fn(),
  registerWithParent: vi.fn(),
}));

vi.mock('../../edge/edge-runtime.js', () => ({
  EdgeRuntime: class {
    constructor(options?: unknown) {
      created(options);
    }
    initialize = initialize;
    shutdown = shutdown;
    registerWithParent = registerWithParent;
    getCapabilities() {
      return {
        nodeId: 'edge-node-1',
        hostname: 'edge-host',
        arch: 'aarch64',
        platform: 'linux',
        totalMemoryMb: 4096,
        cpuCores: 4,
        hasGpu: false,
        tags: ['sensor', 'inference'],
      };
    }
  },
}));

function makeCtx(argv: string[] = []): CommandContext & { stdoutData: string; stderrData: string } {
  let stdoutData = '';
  let stderrData = '';
  return {
    argv,
    stdout: {
      write: (data: string) => {
        stdoutData += data;
        return true;
      },
      isTTY: false,
    } as any,
    stderr: {
      write: (data: string) => {
        stderrData += data;
        return true;
      },
    } as any,
    get stdoutData() {
      return stdoutData;
    },
    get stderrData() {
      return stderrData;
    },
  };
}

describe('edge command', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    registerWithParent.mockResolvedValue({ peerId: 'edge-peer-456' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('start', () => {
    it.each(['abc', '0', '70000'])('rejects --port %s', async (port) => {
      const ctx = makeCtx(['start', '--port', port]);
      expect(await edgeCommand.run(ctx)).toBe(1);
      expect(ctx.stderrData).toContain(`got: ${port}`);
      expect(initialize).not.toHaveBeenCalled();
    });

    it('prints the port of the config', async () => {
      vi.stubEnv('SECUREYEOMAN_PORT', '18791');
      const on = vi.spyOn(process, 'on').mockReturnValue(process);
      const ctx = makeCtx(['start']);
      const done = edgeCommand.run(ctx);
      await vi.waitFor(() => {
        expect(on).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
      });
      expect(ctx.stdoutData).toContain('http://0.0.0.0:18791/health');
      on.mock.calls.find(([signal]) => (signal as string) === 'SIGTERM')![1]();
      expect(await done).toBe(0);
      on.mockRestore();
    });

    it('stops what had started when the start fails', async () => {
      initialize.mockRejectedValue(new Error('listen EADDRINUSE: address already in use'));
      const ctx = makeCtx(['start']);
      expect(await edgeCommand.run(ctx)).toBe(1);
      expect(ctx.stderrData).toContain('Failed to start edge runtime: listen EADDRINUSE');
      expect(shutdown).toHaveBeenCalled();
    });
  });

  it('has correct metadata', () => {
    expect(edgeCommand.name).toBe('edge');
    expect(edgeCommand.description.toLowerCase()).toContain('edge');
  });

  it('shows help with --help', async () => {
    const ctx = makeCtx(['--help']);
    const code = await edgeCommand.run(ctx);
    expect(code).toBe(0);
    expect(ctx.stdoutData).toContain('Usage: secureyeoman edge');
    expect(ctx.stdoutData).toContain('start');
    expect(ctx.stdoutData).toContain('register');
    expect(ctx.stdoutData).toContain('status');
  });

  it('shows help when no subcommand', async () => {
    const ctx = makeCtx([]);
    const code = await edgeCommand.run(ctx);
    expect(code).toBe(0);
  });

  it('returns 1 for unknown subcommand', async () => {
    const ctx = makeCtx(['unknown']);
    const code = await edgeCommand.run(ctx);
    expect(code).toBe(1);
    expect(ctx.stderrData).toContain('Unknown edge subcommand');
  });

  describe('status', () => {
    it('displays edge node capabilities', async () => {
      const ctx = makeCtx(['status']);
      const code = await edgeCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.stdoutData).toContain('edge-node-1');
      expect(ctx.stdoutData).toContain('edge-host');
      expect(ctx.stdoutData).toContain('aarch64');
      expect(ctx.stdoutData).toContain('4096');
      expect(ctx.stdoutData).toContain('sensor, inference');
    });
  });

  describe('register', () => {
    it('requires --parent flag', async () => {
      const oldEnv = process.env.SECUREYEOMAN_PARENT_URL;
      delete process.env.SECUREYEOMAN_PARENT_URL;

      const ctx = makeCtx(['register']);
      const code = await edgeCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.stderrData).toContain('--parent');

      if (oldEnv) process.env.SECUREYEOMAN_PARENT_URL = oldEnv;
    });

    it('registers with parent', async () => {
      const ctx = makeCtx(['register', '--parent', 'http://parent:3000']);
      const code = await edgeCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.stdoutData).toContain('Registered');
      expect(ctx.stdoutData).toContain('edge-peer-456');
    });

    it('leaves the port to the running node', async () => {
      const argv = ['register', '--parent', 'http://parent:3000', '--port', '18791'];
      expect(await edgeCommand.run(makeCtx([...argv, '--token', 'tok']))).toBe(0);
      expect(initialize).not.toHaveBeenCalled();
      expect(created).toHaveBeenCalledWith(expect.objectContaining({ port: 18791 }));
      expect(registerWithParent).toHaveBeenCalledWith('http://parent:3000', 'tok');
    });

    it('rejects a --port that is none', async () => {
      const ctx = makeCtx(['register', '--parent', 'http://parent:3000', '--port', 'abc']);
      expect(await edgeCommand.run(ctx)).toBe(1);
      expect(ctx.stderrData).toContain('got: abc');
      expect(registerWithParent).not.toHaveBeenCalled();
    });

    it.each([
      [new Error('connect ECONNREFUSED 10.0.0.1:3000'), 'connect ECONNREFUSED 10.0.0.1:3000'],
      // What Node has for "localhost": no message, only a code.
      [Object.assign(new AggregateError([]), { code: 'ECONNREFUSED' }), 'ECONNREFUSED'],
    ])('says why the parent cannot be reached', async (cause, reason) => {
      registerWithParent.mockRejectedValue(new TypeError('fetch failed', { cause }));
      const ctx = makeCtx(['register', '--parent', 'http://parent:3000']);
      expect(await edgeCommand.run(ctx)).toBe(1);
      expect(ctx.stderrData).toBe(`Registration failed: ${reason}\n`);
    });
  });
});
