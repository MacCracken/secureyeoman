import { describe, it, expect, vi, beforeEach } from 'vitest';
import { gatewayError, runCommand } from '../__tests__/run-command.js';
import { sandboxCommand } from './sandbox.js';
import type { CommandContext } from '../router.js';

// Mock apiCall
vi.mock('../utils.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../utils.js')>();
  return {
    ...mod,
    apiCall: vi.fn(),
  };
});

// Mock readFileSync via dynamic import
vi.mock('node:fs', async (importOriginal) => {
  const mod = await importOriginal<typeof import('node:fs')>();
  return {
    ...mod,
    readFileSync: vi.fn().mockReturnValue('test content'),
  };
});

import { apiCall } from '../utils.js';
const mockApiCall = vi.mocked(apiCall);

/** The answer to PATCH /api/v1/sandbox/config. */
const switched = (status: object) => ({
  ok: true,
  message: 'Sandbox technology switched. Active immediately.',
  status: { enabled: true, credentialProxyUrl: null, strength: 40, ...status },
});

function makeCtx(argv: string[]): CommandContext & { out: string; err: string } {
  const ctx = {
    argv,
    out: '',
    err: '',
    stdout: {
      write: (s: string) => {
        ctx.out += s;
        return true;
      },
      isTTY: true,
    } as any,
    stderr: {
      write: (s: string) => {
        ctx.err += s;
        return true;
      },
    } as any,
  };
  return ctx;
}

describe('sandbox CLI command', () => {
  beforeEach(() => {
    mockApiCall.mockReset();
  });

  it('shows help with -h', async () => {
    const ctx = makeCtx(['-h']);
    const code = await sandboxCommand.run(ctx);
    expect(code).toBe(0);
    expect(ctx.out).toContain('Usage:');
    expect(ctx.out).toContain('scan');
    expect(ctx.out).toContain('quarantine');
  });

  it('shows help with --help', async () => {
    const ctx = makeCtx(['--help']);
    const code = await sandboxCommand.run(ctx);
    expect(code).toBe(0);
    expect(ctx.out).toContain('Usage:');
  });

  it('returns error for unknown subcommand', async () => {
    const ctx = makeCtx(['unknown']);
    const code = await sandboxCommand.run(ctx);
    expect(code).toBe(1);
    expect(ctx.err).toContain('Unknown subcommand');
  });

  it('returns error for no subcommand', async () => {
    const ctx = makeCtx([]);
    const code = await sandboxCommand.run(ctx);
    expect(code).toBe(1);
  });

  describe('requests and answers', () => {
    const id = '0198c1de-7b1a-7000-8000-1234567890ab';

    beforeEach(async () => {
      const { apiCall: send } = await vi.importActual<typeof import('../utils.js')>('../utils.js');
      mockApiCall.mockImplementation(send);
    });

    it('lists the whole ID, which approve and delete need', async () => {
      const { out } = await runCommand(sandboxCommand, ['quarantine', 'list'], () => ({
        items: [{ id, status: 'quarantined', sourceContext: 'code-execution' }],
      }));
      expect(out).toContain(id);
    });

    it('approves and deletes, also as JSON', async () => {
      const approved = { message: 'Quarantine entry approved', id };
      const approve = await runCommand(
        sandboxCommand,
        ['quarantine', 'approve', id, '--json'],
        () => approved
      );
      expect(approve.requests).toMatchObject([
        { method: 'POST', path: `/api/v1/sandbox/quarantine/${id}/approve` },
      ]);
      expect(JSON.parse(approve.out)).toEqual(approved);

      const remove = await runCommand(
        sandboxCommand,
        ['quarantine', 'delete', id, '--json'],
        () => new Response(null, { status: 204 })
      );
      expect(remove.requests).toMatchObject([
        { method: 'DELETE', path: `/api/v1/sandbox/quarantine/${id}` },
      ]);
      expect(JSON.parse(remove.out)).toEqual({ deleted: id });
    });

    it('encodes the ID', async () => {
      const { requests } = await runCommand(sandboxCommand, ['quarantine', 'delete', '../scan']);
      expect(requests[0]!.path).toBe('/api/v1/sandbox/quarantine/..%2Fscan');
    });

    it.each([
      [['quarantine']],
      [['quarantine', 'approve', id]],
      [['quarantine', 'delete', id]],
      [['policy']],
      [['threats']],
      [['stats']],
      [['config']],
      [['config', 'set', 'technology', 'landlock']],
    ])('prints why the server refused %j', async (argv) => {
      const { code, err } = await runCommand(sandboxCommand, argv, () =>
        gatewayError(503, 'Service Unavailable', 'Quarantine storage not available')
      );
      expect(code).toBe(1);
      expect(err).toContain('Quarantine storage not available (HTTP 503)');
    });

    it('switches the technology', async () => {
      const { code, out, requests } = await runCommand(
        sandboxCommand,
        ['config', 'set', 'technology', 'wasm'],
        () => switched({ technology: 'wasm', sandboxType: 'WasmSandbox' })
      );
      expect(code).toBe(0);
      expect(requests).toMatchObject([
        { method: 'PATCH', path: '/api/v1/sandbox/config', body: { technology: 'wasm' } },
      ]);
      expect(out).toContain('active immediately');
      expect(out).toContain('security.sandbox.technology');
    });

    it.each([
      [true, 'gvisor is not available there'],
      [false, 'security.sandbox.enabled is off in its config file'],
    ])('fails when the server has no sandbox after it (enabled: %s)', async (enabled, reason) => {
      const set = ['config', 'set', 'technology', 'gvisor'];
      const answer = switched({ enabled, technology: 'gvisor', sandboxType: 'NoopSandbox' });
      const { code, out, err } = await runCommand(sandboxCommand, set, () => answer);
      expect(code).toBe(1);
      expect(out).toBe('');
      expect(err).toContain(`without a sandbox: ${reason}`);

      const json = await runCommand(sandboxCommand, [...set, '--json'], () => answer);
      expect(json.code).toBe(1);
      expect(JSON.parse(json.out)).toEqual(answer);
    });

    it('takes no sandbox for a success when that was asked for', async () => {
      const { code } = await runCommand(
        sandboxCommand,
        ['config', 'set', 'technology', 'none'],
        () => switched({ enabled: false, technology: 'none', sandboxType: 'NoopSandbox' })
      );
      expect(code).toBe(0);
    });

    it.each(['maxMemoryMb', 'networkAllowed'])(
      'does not pretend to set %s, which the server only reads at the start',
      async (key) => {
        const { code, err, requests } = await runCommand(
          sandboxCommand,
          ['config', 'set', key, '1'],
          () => ({ ok: true })
        );
        expect(code).toBe(1);
        expect(requests).toEqual([]);
        expect(err).toContain('security.sandbox of the config file');
      }
    );
  });

  // ── stats ─────────────────────────────────────────────────────────────

  describe('stats', () => {
    it('displays stats', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { stats: { total: 42, byVerdict: { pass: 30, block: 2 }, bySeverity: { high: 5 } } },
      } as any);
      const ctx = makeCtx(['stats']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('42');
    });

    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { stats: { total: 10 } },
      } as any);
      const ctx = makeCtx(['--json', 'stats']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ stats: { total: 10 } });
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: null } as any);
      const ctx = makeCtx(['stats']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed');
    });
  });

  // ── policy ────────────────────────────────────────────────────────────

  describe('policy', () => {
    it('displays policy', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { policy: { enabled: true, maxArtifactSizeBytes: 5_000_000, redactSecrets: true } },
      } as any);
      const ctx = makeCtx(['policy']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Externalization Policy');
      expect(ctx.out).toContain('5000000');
    });
  });

  // ── threats ───────────────────────────────────────────────────────────

  describe('threats', () => {
    it('displays threat patterns', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          patternCount: 3,
          categories: ['reverse_shell'],
          stages: ['command_and_control'],
          patterns: [{ id: 'p1', name: 'Test', category: 'test', intentWeight: 0.8 }],
        },
      } as any);
      const ctx = makeCtx(['threats']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Threat Intelligence');
      expect(ctx.out).toContain('3 patterns');
    });
  });

  // ── quarantine ────────────────────────────────────────────────────────

  describe('quarantine', () => {
    it('lists quarantine items', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          items: [
            {
              id: 'abc12345-1234-1234-1234-1234567890ab',
              status: 'quarantined',
              sourceContext: 'test',
            },
          ],
        },
      } as any);
      const ctx = makeCtx(['quarantine', 'list']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Quarantined');
    });

    it('defaults to list', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { items: [] },
      } as any);
      const ctx = makeCtx(['quarantine']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('No quarantined items');
    });

    it('approves an item', async () => {
      mockApiCall.mockResolvedValue({ ok: true, data: {} } as any);
      const ctx = makeCtx(['quarantine', 'approve', 'abc12345-1234']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Approved');
    });

    it('requires id for approve', async () => {
      const ctx = makeCtx(['quarantine', 'approve']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });

    it('deletes an item', async () => {
      mockApiCall.mockResolvedValue({ ok: true, data: {} } as any);
      const ctx = makeCtx(['quarantine', 'delete', 'abc12345-1234']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Deleted');
    });

    it('requires id for delete', async () => {
      const ctx = makeCtx(['quarantine', 'delete']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(1);
    });

    it('returns error for unknown quarantine action', async () => {
      const ctx = makeCtx(['quarantine', 'badaction']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Unknown quarantine action');
    });

    it('handles quarantine list API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: null } as any);
      const ctx = makeCtx(['quarantine', 'list']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed');
    });

    it('outputs quarantine list as JSON with --json', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { items: [{ id: 'q1', status: 'quarantined' }] },
      } as any);
      const ctx = makeCtx(['--json', 'quarantine', 'list']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ items: [{ id: 'q1', status: 'quarantined' }] });
    });

    it('handles approve API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: { error: 'not found' } } as any);
      const ctx = makeCtx(['quarantine', 'approve', 'bad-id']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to approve');
    });

    it('handles delete API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: { error: 'not found' } } as any);
      const ctx = makeCtx(['quarantine', 'delete', 'bad-id']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to delete');
    });
  });

  // ── scan ─────────────────────────────────────────────────────────────────

  describe('scan', () => {
    it('shows usage when no file provided', async () => {
      const ctx = makeCtx(['scan']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });

    it('scans a file and displays results', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          scanResult: {
            verdict: 'pass',
            worstSeverity: 'low',
            findings: [],
            scanDurationMs: 42,
          },
        },
      } as any);
      const ctx = makeCtx(['scan', '/tmp/test.txt']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('pass');
    });

    it('scan outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { scanResult: { verdict: 'pass' } },
      } as any);
      const ctx = makeCtx(['--json', 'scan', '/tmp/test.txt']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ scanResult: { verdict: 'pass' } });
    });

    it('scan handles API failure', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: { error: 'scan error' } } as any);
      const ctx = makeCtx(['scan', '/tmp/test.txt']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Scan failed');
    });

    it('scan handles no scan result returned', async () => {
      mockApiCall.mockResolvedValue({ ok: true, data: {} } as any);
      const ctx = makeCtx(['scan', '/tmp/test.txt']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('No scan result returned');
    });

    it('scan displays findings with severity colors', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          scanResult: {
            verdict: 'block',
            worstSeverity: 'critical',
            findings: [
              { severity: 'critical', category: 'malware', message: 'Detected malware' },
              { severity: 'high', category: 'injection', message: 'SQL injection' },
              { severity: 'low', category: 'style', message: 'Minor issue' },
            ],
            scanDurationMs: 100,
            threatAssessment: {
              intentScore: 0.9,
              classification: 'malicious',
              escalationTier: 'T1',
              matchedPatterns: ['reverse_shell', 'data_exfil'],
            },
          },
        },
      } as any);
      const ctx = makeCtx(['scan', '/tmp/test.txt']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('block');
      expect(ctx.out).toContain('Detected malware');
      expect(ctx.out).toContain('SQL injection');
      expect(ctx.out).toContain('0.9');
      expect(ctx.out).toContain('reverse_shell');
    });

    it('scan truncates findings to 20', async () => {
      const findings = Array.from({ length: 25 }, (_, i) => ({
        severity: 'low',
        category: 'test',
        message: `Finding ${i}`,
      }));
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          scanResult: {
            verdict: 'warn',
            worstSeverity: 'low',
            findings,
            scanDurationMs: 50,
          },
        },
      } as any);
      const ctx = makeCtx(['scan', '/tmp/test.txt']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('and 5 more');
    });

    it('scan displays without threatAssessment', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          scanResult: {
            verdict: 'pass',
            worstSeverity: 'none',
            findings: [],
            scanDurationMs: 10,
          },
        },
      } as any);
      const ctx = makeCtx(['scan', '/tmp/test.txt']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).not.toContain('Intent');
    });

    it('scan handles file read error', async () => {
      const { readFileSync } = await import('node:fs');
      vi.mocked(readFileSync).mockImplementation(() => {
        throw new Error('ENOENT');
      });
      const ctx = makeCtx(['scan', '/nonexistent/file.txt']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to read file');
    });
  });

  // ── policy — additional branches ────────────────────────────────────────

  describe('policy — additional', () => {
    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { policy: { enabled: false } },
      } as any);
      const ctx = makeCtx(['--json', 'policy']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ policy: { enabled: false } });
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: null } as any);
      const ctx = makeCtx(['policy']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to fetch policy');
    });

    it('shows disabled policy', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { policy: { enabled: false, maxArtifactSizeBytes: 0, redactSecrets: false } },
      } as any);
      const ctx = makeCtx(['policy']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('no');
    });
  });

  // ── threats — additional branches ───────────────────────────────────────

  describe('threats — additional', () => {
    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { patternCount: 1, categories: [], stages: [], patterns: [] },
      } as any);
      const ctx = makeCtx(['--json', 'threats']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({
        patternCount: 1,
        categories: [],
        stages: [],
        patterns: [],
      });
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: null } as any);
      const ctx = makeCtx(['threats']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to fetch threat intelligence');
    });
  });

  // ── stats — additional branches ─────────────────────────────────────────

  describe('stats — additional', () => {
    it('displays stats without byVerdict and bySeverity', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { stats: { total: 5 } },
      } as any);
      const ctx = makeCtx(['stats']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('5');
      expect(ctx.out).not.toContain('By Verdict');
    });
  });

  // ── error catch block ───────────────────────────────────────────────────

  describe('error handling', () => {
    it('catches thrown errors', async () => {
      mockApiCall.mockRejectedValue(new Error('Network error'));
      const ctx = makeCtx(['stats']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Network error');
    });

    it('catches non-Error thrown values', async () => {
      mockApiCall.mockRejectedValue('string error');
      const ctx = makeCtx(['stats']);
      const code = await sandboxCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('string error');
    });
  });
});
