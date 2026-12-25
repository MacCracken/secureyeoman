import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Hoisted Mocks ────────────────────────────────────────────

const {
  mockCreateSecureYeoman,
  mockIsOpenSSLAvailable,
  mockGenerateDevCerts,
  mockInstance,
  mockResolveAgnosticPath,
  mockCompose,
} = vi.hoisted(() => {
  const mockInstance = {
    getConfig: vi.fn().mockReturnValue({
      gateway: { host: '127.0.0.1', port: 3000, tls: { enabled: false } },
    }),
    shutdown: vi.fn().mockResolvedValue(undefined),
  };

  return {
    mockCreateSecureYeoman: vi.fn().mockResolvedValue(mockInstance),
    mockIsOpenSSLAvailable: vi.fn().mockReturnValue(true),
    mockGenerateDevCerts: vi.fn().mockReturnValue({
      serverCert: '/certs/server.crt',
      serverKey: '/certs/server.key',
      caCert: '/certs/ca.crt',
    }),
    mockInstance,
    mockResolveAgnosticPath: vi.fn().mockReturnValue(null),
    mockCompose: vi.fn().mockResolvedValue({ stdout: 'Started', stderr: '', code: 0 }),
  };
});

vi.mock('../../secureyeoman.js', () => ({
  createSecureYeoman: mockCreateSecureYeoman,
}));

vi.mock('../../security/cert-gen.js', () => ({
  isOpenSSLAvailable: mockIsOpenSSLAvailable,
  generateDevCerts: mockGenerateDevCerts,
}));

vi.mock('../../version.js', () => ({
  VERSION: '1.2.3',
}));

vi.mock('./agnostic.js', () => ({
  resolveAgnosticPath: mockResolveAgnosticPath,
  compose: mockCompose,
}));

// ─── Tests ────────────────────────────────────────────────────

import { startCommand } from './start.js';

function makeCtx(argv: string[] = []) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    argv,
    stdout: { write: (s: string) => out.push(s) },
    stderr: { write: (s: string) => err.push(s) },
    out,
    err,
  };
}

describe('startCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateSecureYeoman.mockResolvedValue(mockInstance);
    mockInstance.getConfig.mockReturnValue({
      gateway: { host: '127.0.0.1', port: 3000, tls: { enabled: false } },
    });
    mockInstance.shutdown.mockResolvedValue(undefined);
    mockIsOpenSSLAvailable.mockReturnValue(true);
    mockGenerateDevCerts.mockReturnValue({
      serverCert: '/certs/server.crt',
      serverKey: '/certs/server.key',
      caCert: '/certs/ca.crt',
    });
  });

  afterEach(() => {
    // Remove SIGINT/SIGTERM handlers added by the command
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGTERM');
  });

  it('has correct name', () => {
    expect(startCommand.name).toBe('start');
  });

  describe('--help', () => {
    it('prints help and returns 0', async () => {
      const ctx = makeCtx(['--help']);
      const code = await startCommand.run(ctx as any);
      expect(code).toBe(0);
      expect(ctx.out.join('')).toContain('Usage:');
      expect(ctx.out.join('')).toContain('--port');
    });

    it('-h also shows help', async () => {
      const ctx = makeCtx(['-h']);
      const code = await startCommand.run(ctx as any);
      expect(code).toBe(0);
      expect(ctx.out.join('')).toContain('Gateway port');
    });
  });

  describe('--version', () => {
    it('prints version and returns 0', async () => {
      const ctx = makeCtx(['--version']);
      const code = await startCommand.run(ctx as any);
      expect(code).toBe(0);
      expect(ctx.out.join('')).toContain('1.2.3');
    });

    it('-v also shows version', async () => {
      const ctx = makeCtx(['-v']);
      const code = await startCommand.run(ctx as any);
      expect(code).toBe(0);
      expect(ctx.out.join('')).toContain('secureyeoman v1.2.3');
    });
  });

  describe('startup failure', () => {
    it('returns 1 when createSecureYeoman throws', async () => {
      mockCreateSecureYeoman.mockRejectedValue(new Error('Config not found'));
      const ctx = makeCtx([]);
      const code = await startCommand.run(ctx as any);
      expect(code).toBe(1);
      expect(ctx.err.join('')).toContain('Config not found');
    });

    it('says that nothing listens on the port of the database', async () => {
      const refused = new Error('connect ECONNREFUSED 127.0.0.1:5432');
      mockCreateSecureYeoman.mockRejectedValue(new AggregateError([refused]));
      const ctx = makeCtx([]);
      expect(await startCommand.run(ctx as any)).toBe(1);
      expect(ctx.err.join('')).toContain('SecureYeoman: connect ECONNREFUSED 127.0.0.1:5432');
    });

    it('writes failure message on startup error', async () => {
      mockCreateSecureYeoman.mockRejectedValue(new Error('DB failed'));
      const ctx = makeCtx([]);
      await startCommand.run(ctx as any);
      expect(ctx.err.join('')).toContain('Failed to start SecureYeoman');
    });
  });

  describe('--tls flag', () => {
    it('returns 1 when openssl unavailable', async () => {
      mockIsOpenSSLAvailable.mockReturnValue(false);
      const ctx = makeCtx(['--tls']);
      const code = await startCommand.run(ctx as any);
      expect(code).toBe(1);
      expect(ctx.err.join('')).toContain('openssl');
    });

    it('generates dev certs when openssl is available', async () => {
      // Force immediate shutdown by making createSecureYeoman throw after cert gen
      mockCreateSecureYeoman.mockRejectedValue(new Error('no server'));
      const ctx = makeCtx(['--tls']);
      await startCommand.run(ctx as any);
      expect(mockGenerateDevCerts).toHaveBeenCalled();
    });

    it('passes tls config to createSecureYeoman', async () => {
      mockCreateSecureYeoman.mockRejectedValue(new Error('stop'));
      const ctx = makeCtx(['--tls']);
      await startCommand.run(ctx as any);
      expect(mockCreateSecureYeoman).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            overrides: expect.objectContaining({
              gateway: expect.objectContaining({
                tls: expect.objectContaining({ enabled: true }),
              }),
            }),
          }),
        })
      );
      const { tls } = mockCreateSecureYeoman.mock.lastCall![0].config.overrides.gateway;
      expect(tls).not.toHaveProperty('caPath'); // it would ask every browser for a certificate
    });
  });

  describe('--tls with a certificate in the config', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sy-start-'));
    const configPath = join(dir, 'secureyeoman.yaml');

    afterAll(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('uses that certificate', async () => {
      writeFileSync(
        configPath,
        'gateway:\n  tls:\n    certPath: /etc/sy/tls.crt\n    keyPath: /etc/sy/tls.key\n'
      );
      mockCreateSecureYeoman.mockRejectedValue(new Error('stop'));
      await startCommand.run(makeCtx(['--tls', '-c', configPath]) as any);
      expect(mockGenerateDevCerts).not.toHaveBeenCalled();
      expect(mockCreateSecureYeoman.mock.calls[0]![0].config.overrides).toEqual({
        gateway: { tls: { enabled: true } },
      });
    });
  });

  describe('help', () => {
    it('names the real defaults and flags', async () => {
      const ctx = makeCtx(['--help']);
      await startCommand.run(ctx as any);
      const help = ctx.out.join('');
      expect(help).toContain('18789');
      expect(help).toContain('--dashboard-dist');
      expect(help).not.toContain('3000');
      // The configuration has no such level.
      expect(help).not.toContain('fatal');
    });
  });

  describe('flag parsing', () => {
    it.each([
      [['--url', 'http://sy.test', 'status'], '--url'],
      [['--prot', '4000'], '--prot'],
      [['--port'], '--port'],
    ])('starts no server for %j', async (argv, named) => {
      const ctx = makeCtx(argv);
      expect(await startCommand.run(ctx as any)).toBe(1);
      expect(ctx.err.join('')).toContain(`without its value: ${named}\n`);
      expect(mockCreateSecureYeoman).not.toHaveBeenCalled();
    });

    it('refuses a port that is no number instead of starting on another one', async () => {
      const ctx = makeCtx(['--port', '80a']);
      expect(await startCommand.run(ctx as any)).toBe(1);
      expect(ctx.err.join('')).toContain('80a');
      expect(mockCreateSecureYeoman).not.toHaveBeenCalled();
    });

    it('hands port 0 to the check of the configuration', async () => {
      mockCreateSecureYeoman.mockRejectedValue(new Error('stop'));
      await startCommand.run(makeCtx(['--port', '0']) as any);
      expect(mockCreateSecureYeoman.mock.calls[0]![0].config.overrides).toEqual({
        gateway: { port: 0 },
      });
    });

    it('passes port override to createSecureYeoman', async () => {
      mockCreateSecureYeoman.mockRejectedValue(new Error('stop'));
      const ctx = makeCtx(['-p', '4000']);
      await startCommand.run(ctx as any);
      expect(mockCreateSecureYeoman).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            overrides: expect.objectContaining({
              gateway: expect.objectContaining({ port: 4000 }),
            }),
          }),
        })
      );
    });

    it('passes log-level override to createSecureYeoman', async () => {
      mockCreateSecureYeoman.mockRejectedValue(new Error('stop'));
      const ctx = makeCtx(['-l', 'debug']);
      await startCommand.run(ctx as any);
      expect(mockCreateSecureYeoman).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            overrides: expect.objectContaining({
              logging: { level: 'debug' },
            }),
          }),
        })
      );
    });

    it('passes config path to createSecureYeoman', async () => {
      mockCreateSecureYeoman.mockRejectedValue(new Error('stop'));
      const ctx = makeCtx(['-c', '/etc/sy.yaml']);
      await startCommand.run(ctx as any);
      expect(mockCreateSecureYeoman).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({ configPath: '/etc/sy.yaml' }),
        })
      );
    });
  });

  describe('banner', () => {
    it('shows https when the config turns TLS on, then stops on SIGINT', async () => {
      mockInstance.getConfig.mockReturnValue({
        gateway: { host: '127.0.0.1', port: 18789, tls: { enabled: true } },
      });
      const ctx = makeCtx([]);
      const running = startCommand.run(ctx as any);
      await vi.waitFor(() => {
        expect(process.listenerCount('SIGINT')).toBeGreaterThan(0);
      });
      process.emit('SIGINT');
      expect(await running).toBe(0);
      expect(mockInstance.shutdown).toHaveBeenCalled();
      expect(ctx.out.join('')).toContain('https://127.0.0.1:18789/health');
    });
  });

  describe('AGNOSTIC_AUTO_START', () => {
    beforeEach(() => {
      delete process.env.AGNOSTIC_AUTO_START;
    });

    afterEach(() => {
      delete process.env.AGNOSTIC_AUTO_START;
    });

    it('does not call compose when AGNOSTIC_AUTO_START is not set', async () => {
      mockCreateSecureYeoman.mockRejectedValue(new Error('stop'));
      const ctx = makeCtx([]);
      await startCommand.run(ctx as any);
      expect(mockCompose).not.toHaveBeenCalled();
    });

    it('does not call compose when AGNOSTIC_AUTO_START=false', async () => {
      process.env.AGNOSTIC_AUTO_START = 'false';
      mockCreateSecureYeoman.mockRejectedValue(new Error('stop'));
      const ctx = makeCtx([]);
      await startCommand.run(ctx as any);
      expect(mockCompose).not.toHaveBeenCalled();
    });

    it('skips with warning when AGNOSTIC_AUTO_START=true but path not found', async () => {
      process.env.AGNOSTIC_AUTO_START = 'true';
      mockResolveAgnosticPath.mockReturnValue(null);
      mockCreateSecureYeoman.mockRejectedValue(new Error('stop'));
      const ctx = makeCtx([]);
      await startCommand.run(ctx as any);
      expect(mockCompose).not.toHaveBeenCalled();
    });

    it('runs compose up -d when AGNOSTIC_AUTO_START=true and path found', async () => {
      process.env.AGNOSTIC_AUTO_START = 'true';
      mockResolveAgnosticPath.mockReturnValue('/repos/agnostic');
      mockCompose.mockResolvedValue({ stdout: 'Started', stderr: '', code: 0 });
      mockCreateSecureYeoman.mockRejectedValue(new Error('stop'));
      const ctx = makeCtx([]);
      await startCommand.run(ctx as any);
      expect(mockCompose).toHaveBeenCalledWith('/repos/agnostic', ['up', '-d', '--remove-orphans']);
    });

    it('logs warning and continues when compose fails', async () => {
      process.env.AGNOSTIC_AUTO_START = 'true';
      mockResolveAgnosticPath.mockReturnValue('/repos/agnostic');
      mockCompose.mockResolvedValue({ stdout: '', stderr: 'Docker not running', code: 1 });
      mockCreateSecureYeoman.mockRejectedValue(new Error('stop'));
      const ctx = makeCtx([]);
      const code = await startCommand.run(ctx as any);
      // start command itself still exits 1 due to createSecureYeoman rejection
      expect(code).toBe(1);
      expect(ctx.out.join('')).toContain('compose up exited 1');
    });

    it('prints auto-start path in stdout when successful', async () => {
      process.env.AGNOSTIC_AUTO_START = 'true';
      mockResolveAgnosticPath.mockReturnValue('/home/user/agnostic');
      mockCompose.mockResolvedValue({ stdout: 'Network created', stderr: '', code: 0 });
      mockCreateSecureYeoman.mockRejectedValue(new Error('stop'));
      const ctx = makeCtx([]);
      await startCommand.run(ctx as any);
      expect(ctx.out.join('')).toContain('/home/user/agnostic');
      expect(ctx.out.join('')).toContain('Agnostic fleet started');
    });

    it('help text includes AGNOSTIC_AUTO_START', async () => {
      const ctx = makeCtx(['--help']);
      await startCommand.run(ctx as any);
      expect(ctx.out.join('')).toContain('AGNOSTIC_AUTO_START');
    });
  });
});
