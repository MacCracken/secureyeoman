/**
 * SandboxManager — Phase 105 supplementary coverage tests.
 *
 * Tests platform-specific branches in detect()/createSandbox() and
 * the credential-proxy start/stop methods.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockLinuxGetCapabilities = vi.fn();
const mockDarwinGetCapabilities = vi.fn();
const mockProxyStart = vi.fn();
const mockProxyStop = vi.fn();

vi.mock('./linux-sandbox.js', () => ({
  LinuxSandbox: class MockLinuxSandbox {
    opts: any;
    constructor(opts?: any) {
      this.opts = opts;
    }
    isAvailable() {
      return !this.opts?.enforceLandlock || mockLinuxGetCapabilities().landlock;
    }
    getCapabilities() {
      return mockLinuxGetCapabilities();
    }
    async run(fn: () => Promise<unknown>) {
      const violations = this.opts?.enforceLandlock ? [] : [{ type: 'isolation', description: '' }];
      return { success: true, result: await fn(), violations };
    }
    readonly [Symbol.toStringTag] = 'LinuxSandbox';
  },
}));

vi.mock('./darwin-sandbox.js', () => ({
  DarwinSandbox: class MockDarwinSandbox {
    isAvailable() {
      return true;
    }
    getCapabilities() {
      return mockDarwinGetCapabilities();
    }
    readonly [Symbol.toStringTag] = 'DarwinSandbox';
  },
}));

// Mock all sandbox backends that resolveAuto() tries (return isAvailable=false)
vi.mock('./firecracker-sandbox.js', () => ({
  FirecrackerSandbox: class {
    isAvailable() {
      return false;
    }
    getCapabilities() {
      return { platform: 'linux' };
    }
  },
}));
vi.mock('./gvisor-sandbox.js', () => ({
  GVisorSandbox: class {
    isAvailable() {
      return false;
    }
    getCapabilities() {
      return { platform: 'linux' };
    }
  },
}));
vi.mock('./sgx-sandbox.js', () => ({
  SgxSandbox: class {
    isAvailable() {
      return false;
    }
    getCapabilities() {
      return { platform: 'linux' };
    }
  },
}));
vi.mock('./sev-sandbox.js', () => ({
  SevSandbox: class {
    isAvailable() {
      return false;
    }
    getCapabilities() {
      return { platform: 'linux' };
    }
  },
}));
vi.mock('./wasm-sandbox.js', () => ({
  WasmSandbox: class {
    isAvailable() {
      return false;
    }
    getCapabilities() {
      return { platform: 'other' };
    }
  },
}));
vi.mock('./agnos-sandbox.js', () => ({
  AgnosSandbox: class {
    isAvailable() {
      return false;
    }
    getCapabilities() {
      return { platform: 'linux' };
    }
  },
  isAgnosticOS: () => false,
}));

vi.mock('./credential-proxy.js', () => ({
  CredentialProxy: class MockCredentialProxy {
    constructor(_opts: any) {}
    start() {
      return mockProxyStart();
    }
  },
}));

vi.mock('../logging/logger.js', () => ({
  getLogger: vi.fn(() => {
    throw new Error('no global logger');
  }),
  createNoopLogger: vi.fn(() => ({
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn().mockReturnThis(),
    level: 'silent',
  })),
}));

import { SandboxManager } from './manager.js';
import { AgnosSandbox } from './agnos-sandbox.js';

const makeLogger = () => ({
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  trace: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn().mockReturnThis(),
  level: 'info',
});

function makeConfig(overrides: any = {}) {
  return {
    enabled: true,
    technology: 'none' as const,
    allowedReadPaths: [],
    allowedWritePaths: [],
    maxMemoryMb: 256,
    maxCpuPercent: 50,
    maxFileSizeMb: 10,
    networkAllowed: false,
    ...overrides,
  };
}

describe('SandboxManager — Phase 105 platform + proxy coverage', () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, writable: true });
    vi.clearAllMocks();
  });

  // ── detect() platform branches ───────────────────────────────────────

  describe('detect() on linux', () => {
    it('delegates to LinuxSandbox.getCapabilities()', () => {
      Object.defineProperty(process, 'platform', { value: 'linux', writable: true });
      mockLinuxGetCapabilities.mockReturnValue({
        landlock: true,
        seccomp: true,
        namespaces: true,
        rlimits: true,
        platform: 'linux',
      });
      const mgr = new SandboxManager(makeConfig(), { logger: makeLogger() as any });
      const caps = mgr.detect();
      expect(caps.platform).toBe('linux');
      expect(caps.landlock).toBe(true);
      expect(mockLinuxGetCapabilities).toHaveBeenCalled();
    });
  });

  describe('detect() on darwin', () => {
    it('delegates to DarwinSandbox.getCapabilities()', () => {
      Object.defineProperty(process, 'platform', { value: 'darwin', writable: true });
      mockDarwinGetCapabilities.mockReturnValue({
        landlock: false,
        seccomp: false,
        namespaces: false,
        rlimits: false,
        platform: 'darwin',
      });
      const mgr = new SandboxManager(makeConfig(), { logger: makeLogger() as any });
      const caps = mgr.detect();
      expect(caps.platform).toBe('darwin');
      expect(mockDarwinGetCapabilities).toHaveBeenCalled();
    });
  });

  describe('detect() on win32/other', () => {
    it('returns fallback capabilities for win32', () => {
      Object.defineProperty(process, 'platform', { value: 'win32', writable: true });
      const mgr = new SandboxManager(makeConfig(), { logger: makeLogger() as any });
      const caps = mgr.detect();
      expect(caps.platform).toBe('win32');
      expect(caps.landlock).toBe(false);
    });

    it('returns fallback capabilities for unknown platform', () => {
      Object.defineProperty(process, 'platform', { value: 'freebsd', writable: true });
      const mgr = new SandboxManager(makeConfig(), { logger: makeLogger() as any });
      const caps = mgr.detect();
      expect(caps.platform).toBe('other');
    });
  });

  // ── createSandbox() technology branches ──────────────────────────────

  describe('createSandbox() with auto on linux', () => {
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'linux', writable: true });
    });

    it('creates LinuxSandbox with enforceLandlock=true when landlock available', () => {
      mockLinuxGetCapabilities.mockReturnValue({
        landlock: true,
        seccomp: true,
        namespaces: true,
        rlimits: true,
        platform: 'linux',
      });
      const mgr = new SandboxManager(makeConfig({ enabled: true, technology: 'auto' }), {
        logger: makeLogger() as any,
      });
      const sb = mgr.createSandbox();
      expect((sb as any).opts).toEqual({ enforceLandlock: true });
    });

    it('creates LinuxSandbox with enforceLandlock=false when landlock unavailable', () => {
      mockLinuxGetCapabilities.mockReturnValue({
        landlock: false,
        seccomp: true,
        namespaces: true,
        rlimits: true,
        platform: 'linux',
      });
      const mgr = new SandboxManager(makeConfig({ enabled: true, technology: 'auto' }), {
        logger: makeLogger() as any,
      });
      const sb = mgr.createSandbox();
      expect((sb as any).opts).toEqual({ enforceLandlock: false });
    });

    it('shows strength and health of what is really in use', async () => {
      const capabilities = { landlock: true, seccomp: false, platform: 'linux' };
      mockLinuxGetCapabilities.mockReturnValue(capabilities);
      const confined = new SandboxManager(makeConfig({ technology: 'auto' }), {
        logger: makeLogger() as any,
      });
      expect(confined.getStatus().strength).toBe(50);
      expect((await confined.healthCheck()).healthy).toBe(true);

      mockLinuxGetCapabilities.mockReturnValue({ ...capabilities, landlock: false });
      const logger = makeLogger();
      const bare = new SandboxManager(makeConfig({ technology: 'auto' }), {
        logger: logger as any,
      });
      expect(bare.getStatus().strength).toBe(0);
      expect((await bare.healthCheck()).healthy).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('without isolation'));
    });
  });

  describe('createSandbox() with auto on darwin', () => {
    it('creates DarwinSandbox (WASM mocked unavailable)', () => {
      Object.defineProperty(process, 'platform', { value: 'darwin', writable: true });
      mockDarwinGetCapabilities.mockReturnValue({
        landlock: false,
        seccomp: false,
        namespaces: false,
        rlimits: false,
        platform: 'darwin',
      });
      const mgr = new SandboxManager(makeConfig({ enabled: true, technology: 'auto' }), {
        logger: makeLogger() as any,
      });
      const sb = mgr.createSandbox();
      // WASM is mocked as unavailable, so falls through to DarwinSandbox
      expect(sb.constructor.name).toBe('MockDarwinSandbox');
    });
  });

  describe('createSandbox() with auto on other', () => {
    it('falls back to NoopSandbox and does not call that healthy', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32', writable: true });
      const logger = makeLogger();
      const mgr = new SandboxManager(makeConfig({ enabled: true, technology: 'auto' }), {
        logger: logger as any,
      });
      const sb = mgr.createSandbox();
      expect(sb.constructor.name).toBe('NoopSandbox');
      expect(logger.warn).toHaveBeenCalledWith(
        expect.any(Object),
        expect.stringContaining('No sandbox available')
      );
      const health = await mgr.healthCheck();
      expect(health.healthy).toBe(false);
      expect(health.error).toContain('without isolation');
    });
  });

  describe('createSandbox() with landlock technology', () => {
    it('creates LinuxSandbox with enforceLandlock on linux', () => {
      Object.defineProperty(process, 'platform', { value: 'linux', writable: true });
      mockLinuxGetCapabilities.mockReturnValue({
        landlock: true,
        seccomp: true,
        namespaces: true,
        rlimits: true,
        platform: 'linux',
      });
      const mgr = new SandboxManager(makeConfig({ enabled: true, technology: 'landlock' }), {
        logger: makeLogger() as any,
      });
      const sb = mgr.createSandbox();
      expect((sb as any).opts).toEqual({ enforceLandlock: true });
    });
  });

  // ── getLogger fallback ───────────────────────────────────────────────

  describe('getLogger() fallback', () => {
    it('falls back to createNoopLogger when global logger throws', () => {
      const mgr = new SandboxManager(makeConfig({ enabled: false }));
      // createSandbox calls getLogger() internally
      const sb = mgr.createSandbox();
      expect(sb.constructor.name).toBe('NoopSandbox');
    });
  });

  // ── Credential proxy start/stop ──────────────────────────────────────

  describe('startProxy', () => {
    it('starts credential proxy and returns URL', async () => {
      mockProxyStart.mockResolvedValue({
        proxyUrl: 'http://127.0.0.1:9999',
        stop: mockProxyStop,
      });
      const mgr = new SandboxManager(makeConfig(), { logger: makeLogger() as any });
      const url = await mgr.startProxy(
        [{ match: '*.example.com', headers: { Authorization: 'Bearer tok' } }],
        ['example.com']
      );
      expect(url).toBe('http://127.0.0.1:9999');
    });

    it('starts its own proxy when daimon reports one that does not listen', async () => {
      mockProxyStart.mockResolvedValue({ proxyUrl: 'http://127.0.0.1:9999', stop: mockProxyStop });
      const mgr = new SandboxManager(makeConfig(), { logger: makeLogger() as any });
      const daimon = Object.assign(new AgnosSandbox(), {
        startCredentialProxy: async () => ({ http_proxy: 'http://127.0.0.1:0' }),
      });
      (mgr as any).sandbox = daimon;
      expect(await mgr.startProxy([], [])).toBe('http://127.0.0.1:9999');
    });

    it('stops existing proxy before starting new one', async () => {
      const stop1 = vi.fn().mockResolvedValue(undefined);
      mockProxyStart
        .mockResolvedValueOnce({ proxyUrl: 'http://127.0.0.1:9001', stop: stop1 })
        .mockResolvedValueOnce({ proxyUrl: 'http://127.0.0.1:9002', stop: vi.fn() });
      const mgr = new SandboxManager(makeConfig(), { logger: makeLogger() as any });
      await mgr.startProxy([], []);
      const url2 = await mgr.startProxy([], []);
      expect(stop1).toHaveBeenCalled();
      expect(url2).toBe('http://127.0.0.1:9002');
    });

    it('swallows error when stopping previous proxy', async () => {
      const stop1 = vi.fn().mockRejectedValue(new Error('already stopped'));
      mockProxyStart
        .mockResolvedValueOnce({ proxyUrl: 'http://127.0.0.1:9001', stop: stop1 })
        .mockResolvedValueOnce({ proxyUrl: 'http://127.0.0.1:9002', stop: vi.fn() });
      const mgr = new SandboxManager(makeConfig(), { logger: makeLogger() as any });
      await mgr.startProxy([], []);
      // Should not throw even though stop1 rejects
      const url2 = await mgr.startProxy([], []);
      expect(url2).toBe('http://127.0.0.1:9002');
    });
  });

  describe('stopProxy', () => {
    it('stops proxy and clears handle', async () => {
      const stop = vi.fn().mockResolvedValue(undefined);
      mockProxyStart.mockResolvedValue({ proxyUrl: 'http://127.0.0.1:9999', stop });
      const mgr = new SandboxManager(makeConfig(), { logger: makeLogger() as any });
      await mgr.startProxy([], []);
      await mgr.stopProxy();
      expect(stop).toHaveBeenCalled();
    });

    it('is a no-op when no proxy is running', async () => {
      const mgr = new SandboxManager(makeConfig(), { logger: makeLogger() as any });
      // Should not throw
      await mgr.stopProxy();
    });
  });

  describe('getStatus with proxy', () => {
    it('includes credentialProxyUrl when proxy is running', async () => {
      Object.defineProperty(process, 'platform', { value: 'linux', writable: true });
      mockLinuxGetCapabilities.mockReturnValue({
        landlock: false,
        seccomp: false,
        namespaces: false,
        rlimits: false,
        platform: 'linux',
      });
      mockProxyStart.mockResolvedValue({
        proxyUrl: 'http://127.0.0.1:8888',
        stop: vi.fn(),
      });
      const mgr = new SandboxManager(makeConfig({ enabled: false }), {
        logger: makeLogger() as any,
      });
      await mgr.startProxy([], []);
      const status = mgr.getStatus();
      expect(status.credentialProxyUrl).toBe('http://127.0.0.1:8888');
    });
  });
});
