import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mocks ────────────────────────────────────────────────────

const { mockApiCall } = vi.hoisted(() => ({
  mockApiCall: vi.fn(),
}));

vi.mock('../utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils.js')>();
  return {
    ...actual,
    apiCall: mockApiCall,
  };
});

// ─── Tests ────────────────────────────────────────────────────

import { gatewayError, runCommand } from '../__tests__/run-command.js';
import { extensionCommand } from './extension.js';

function makeCtx(argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    argv,
    stdout: {
      write: (s: string) => {
        out.push(s);
      },
    },
    stderr: {
      write: (s: string) => {
        err.push(s);
      },
    },
    out,
    err,
  };
}

/** Lets the mock of this file send real requests, for runCommand. */
async function sendRequests(): Promise<void> {
  const { apiCall } = await vi.importActual<typeof import('../utils.js')>('../utils.js');
  mockApiCall.mockImplementation(apiCall);
}

describe('extensionCommand', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  describe('help', () => {
    it('shows usage with no args', async () => {
      const ctx = makeCtx([]);
      const code = await extensionCommand.run(ctx as any);
      expect(code).toBe(0);
      expect(ctx.out.join('')).toContain('Usage:');
    });

    it('shows usage with --help flag', async () => {
      const ctx = makeCtx(['--help']);
      const code = await extensionCommand.run(ctx as any);
      expect(code).toBe(0);
      expect(ctx.out.join('')).toContain('Subcommands:');
    });
  });

  describe('list', () => {
    it('prints table of extensions', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          extensions: [{ id: 'ext-uuid-1', name: 'my-ext', version: '1.0.0', hooks: [] }],
        },
      });

      const ctx = makeCtx(['list']);
      const code = await extensionCommand.run(ctx as any);
      expect(code).toBe(0);
      expect(ctx.out.join('')).toContain('my-ext');
      // The whole ID, because "remove" needs it; and no state that the server does not send.
      expect(ctx.out.join('')).toContain('ext-uuid-1');
      expect(ctx.out.join('')).not.toContain('ENABLED');
    });

    it('outputs JSON with --json flag', async () => {
      const data = {
        extensions: [{ id: 'ext-uuid-1', name: 'test', version: '1.0', hooks: [] }],
      };
      mockApiCall.mockResolvedValue({ ok: true, data });

      const ctx = makeCtx(['list', '--json']);
      const code = await extensionCommand.run(ctx as any);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out.join(''))).toEqual(data);
    });

    it('returns 1 on API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, status: 500 });
      const ctx = makeCtx(['list']);
      const code = await extensionCommand.run(ctx as any);
      expect(code).toBe(1);
      expect(ctx.err.join('')).toContain('500');
    });
  });

  describe('hooks', () => {
    it('prints hook registrations table', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          hooks: [
            {
              id: 'hook-uuid-long',
              hookPoint: 'task:before-create',
              extensionId: 'ext-uuid-1',
              priority: 10,
              semantics: 'veto',
            },
          ],
        },
      });

      const ctx = makeCtx(['hooks']);
      const code = await extensionCommand.run(ctx as any);
      expect(code).toBe(0);
      expect(ctx.out.join('')).toMatch(/hook-uuid-long +task:before-create +ext-uuid-1 +veto +10/);
    });

    it('returns 1 on API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, status: 404 });
      const ctx = makeCtx(['hooks']);
      expect(await extensionCommand.run(ctx as any)).toBe(1);
    });
  });

  describe('webhooks', () => {
    it('prints webhook table', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          webhooks: [
            {
              id: 'wh-uuid',
              url: 'http://example.com/hook',
              hookPoints: ['a', 'b'],
              enabled: true,
            },
          ],
        },
      });

      const ctx = makeCtx(['webhooks']);
      const code = await extensionCommand.run(ctx as any);
      expect(code).toBe(0);
      expect(ctx.out.join('')).toContain('example.com');
    });

    it('returns 1 on API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, status: 502 });
      const ctx = makeCtx(['webhooks']);
      expect(await extensionCommand.run(ctx as any)).toBe(1);
    });
  });

  describe('discover', () => {
    it('prints discovery count', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          manifests: [{ id: 'e1', name: 'found-ext', version: '2.0.0', hooks: [] }],
          count: 1,
        },
      });

      const ctx = makeCtx(['discover']);
      const code = await extensionCommand.run(ctx as any);
      expect(code).toBe(0);
      expect(ctx.out.join('')).toContain('1 extension');
      expect(ctx.out.join('')).toContain('found-ext 2.0.0');
    });

    it('prints JSON with --json', async () => {
      await sendRequests();
      const answer = { manifests: [], count: 0 };
      const { out } = await runCommand(extensionCommand, ['discover', '--json'], () => answer);
      expect(JSON.parse(out)).toEqual(answer);
    });

    it('returns 1 on discovery failure', async () => {
      mockApiCall.mockResolvedValue({ ok: false, status: 500 });
      const ctx = makeCtx(['discover']);
      expect(await extensionCommand.run(ctx as any)).toBe(1);
    });
  });

  describe('remove', () => {
    it('removes extension by ID', async () => {
      mockApiCall.mockResolvedValue({ ok: true, data: {} });
      const ctx = makeCtx(['remove', 'ext-123']);
      const code = await extensionCommand.run(ctx as any);
      expect(code).toBe(0);
      expect(ctx.out.join('')).toContain('ext-123');
    });

    it('prints JSON with --json, also before the subcommand', async () => {
      await sendRequests();
      const { code, out } = await runCommand(
        extensionCommand,
        ['--json', 'remove', 'ext-123'],
        () => new Response(null, { status: 204 })
      );
      expect(code).toBe(0);
      expect(JSON.parse(out)).toEqual({ deleted: true });
    });

    it('returns 1 when no ID provided', async () => {
      const ctx = makeCtx(['remove']);
      const code = await extensionCommand.run(ctx as any);
      expect(code).toBe(1);
      expect(ctx.err.join('')).toContain('Usage:');
    });

    it('returns 1 on API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, status: 404 });
      const ctx = makeCtx(['remove', 'ext-123']);
      expect(await extensionCommand.run(ctx as any)).toBe(1);
    });
  });

  it.each([
    [['list'], 'GET', '/api/v1/extensions'],
    [['hooks'], 'GET', '/api/v1/extensions/hooks'],
    [['webhooks'], 'GET', '/api/v1/extensions/webhooks'],
    [['discover'], 'POST', '/api/v1/extensions/discover'],
    [['remove', 'a/b'], 'DELETE', '/api/v1/extensions/a%2Fb'],
  ])('sends the token with %j and prints why it failed', async (argv, method, path) => {
    await sendRequests();
    const { code, err, requests } = await runCommand(
      extensionCommand,
      [...argv, '--token', 'jwt'],
      () => gatewayError(403, 'Forbidden', 'Missing permission extensions:read')
    );
    expect(code).toBe(1);
    expect(requests).toMatchObject([{ method, path, headers: { Authorization: 'Bearer jwt' } }]);
    expect(err).toContain('Missing permission extensions:read (HTTP 403)');
  });

  describe('unknown subcommand', () => {
    it('returns 1 with error message', async () => {
      const ctx = makeCtx(['invalid-sub']);
      const code = await extensionCommand.run(ctx as any);
      expect(code).toBe(1);
      expect(ctx.err.join('')).toContain('Unknown subcommand');
    });
  });

  describe('network error', () => {
    it('returns 1 and writes error message', async () => {
      mockApiCall.mockRejectedValue(new Error('ECONNREFUSED'));
      const ctx = makeCtx(['list']);
      const code = await extensionCommand.run(ctx as any);
      expect(code).toBe(1);
      expect(ctx.err.join('')).toContain('ECONNREFUSED');
    });
  });
});
