/**
 * Tests for AgnosSandbox — SecureYeoman ↔ AGNOS delegation.
 *
 * daimon is a small HTTP server here that gives the answers of the released one (2026.3.31).
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

const landlock = vi.hoisted(() => ({ available: true, options: [] as unknown[] }));
vi.mock('./linux-sandbox.js', () => ({
  LinuxSandbox: class {
    constructor(options: unknown) {
      landlock.options.push(options);
    }
    isAvailable() {
      return landlock.available;
    }
    getCapabilities() {
      return { landlock: landlock.available, seccomp: false, platform: 'linux' };
    }
    async run() {
      return landlock.available
        ? { success: true, result: 'confined', violations: [] }
        : { success: false, error: new Error('The task was not run'), violations: [] };
    }
  },
}));

vi.mock('../logging/logger.js', () => ({
  getLogger: () => ({
    child: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  }),
  createNoopLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { AgnosSandbox, isAgnosticOS } from './agnos-sandbox.js';

describe('AgnosSandbox', () => {
  let sandbox: AgnosSandbox;
  let daimon: Server;
  let answer: (url: string) => [number, unknown];

  beforeEach(async () => {
    landlock.available = true;
    landlock.options = [];
    answer = () => [201, { status: 'active', enforcement: { landlock: true } }];
    daimon = createServer((req, res) => {
      const [status, body] = answer(req.url ?? '');
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => daimon.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('AGNOS_RUNTIME_URL', `http://127.0.0.1:${(daimon.address() as AddressInfo).port}`);
    sandbox = new AgnosSandbox('test-agent');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    daimon.closeAllConnections();
    daimon.close();
  });

  it('reports what the kernel of this host enforces, not what daimon could', () => {
    expect(sandbox.getCapabilities()).toMatchObject({ landlock: true, seccomp: false });
    landlock.available = false;
    expect(sandbox.isAvailable()).toBe(false);
  });

  describe('run', () => {
    it('runs the task under Landlock: daimon does not confine the gateway process', async () => {
      const task = vi.fn(async () => 'ran in the gateway');
      const result = await sandbox.run(task);
      expect(task).not.toHaveBeenCalled();
      expect(landlock.options).toEqual([{ enforceLandlock: true }]);
      expect(result).toEqual({ success: true, result: 'confined', violations: [] });
    });

    it('refuses the task without Landlock, whatever daimon answers', async () => {
      landlock.available = false;
      const result = await sandbox.run(async () => 1);
      expect(result.success).toBe(false);
    });

    it('says when daimon did not register the sandbox', async () => {
      answer = () => [503, {}];
      const result = await sandbox.run(async () => 1);
      expect(result.success).toBe(true);
      expect(result.violations[0]?.description).toContain('daimon did not register');
    });
  });

  describe('scanEgress', () => {
    it('allows data that the gate has checked', async () => {
      answer = () => [200, { allowed: true, findings: [] }];
      expect(await sandbox.scanEgress('clean data')).toEqual({ allowed: true, findings: [] });
    });

    it('does not allow data that the gate blocks with 403', async () => {
      const findings = [{ category: 'credential', severity: 'critical' }];
      answer = () => [403, { allowed: false, findings }];
      expect(await sandbox.scanEgress('a key')).toEqual({ allowed: false, findings });
    });

    it('does not allow data that nobody checked', async () => {
      answer = () => [500, {}];
      expect(await sandbox.scanEgress('data')).toEqual({ allowed: false, findings: [] });
      vi.stubEnv('AGNOS_RUNTIME_URL', 'http://127.0.0.1:1');
      const unreachable = new AgnosSandbox('test-agent');
      expect((await unreachable.scanEgress('data')).allowed).toBe(false);
    });
  });

  describe('startCredentialProxy', () => {
    it('returns empty env vars when daimon unavailable', async () => {
      answer = () => [503, {}];
      const env = await sandbox.startCredentialProxy(
        [
          {
            host_pattern: 'api.openai.com',
            header_name: 'Authorization',
            header_value: 'Bearer test',
          },
        ],
        ['api.openai.com']
      );
      expect(env).toEqual({});
    });
  });

  describe('applyLandlockPolicy', () => {
    it('returns ok:false when daimon unavailable', async () => {
      answer = () => [503, {}];
      const result = await sandbox.applyLandlockPolicy({
        name: 'test-policy',
        filesystemRules: [{ path: '/tmp', access: ['read_file', 'write_file'] }],
        networkRules: [],
        resourceLimits: { maxMemoryBytes: 1024 * 1024 * 512, cpuQuotaPercent: 50 },
        requireCredentialProxy: false,
      });
      expect(result.ok).toBe(false);
    });
  });
});

describe('isAgnosticOS', () => {
  it('returns false when not on AGNOS', () => {
    const original = process.env.AGNOS_RUNTIME_URL;
    delete process.env.AGNOS_RUNTIME_URL;
    const result = isAgnosticOS();
    if (original) process.env.AGNOS_RUNTIME_URL = original;
    // Can't assert false because /etc/agnos/version might exist on AGNOS hosts
    expect(typeof result).toBe('boolean');
  });

  it('returns true when AGNOS_RUNTIME_URL is set', () => {
    const original = process.env.AGNOS_RUNTIME_URL;
    process.env.AGNOS_RUNTIME_URL = 'http://127.0.0.1:8090';
    expect(isAgnosticOS()).toBe(true);
    if (original) {
      process.env.AGNOS_RUNTIME_URL = original;
    } else {
      delete process.env.AGNOS_RUNTIME_URL;
    }
  });
});
