import { describe, it, expect, vi, beforeEach } from 'vitest';
import { alertCommand } from './alert.js';
import type { CommandContext } from '../router.js';

// Mock apiCall
vi.mock('../utils.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../utils.js')>();
  return {
    ...mod,
    apiCall: vi.fn(),
  };
});

import { apiCall } from '../utils.js';
const mockApiCall = vi.mocked(apiCall);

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

const RULE = {
  id: 'r1',
  name: 'High CPU',
  description: 'Too busy',
  metricPath: 'resources.cpuPercent',
  operator: 'gt',
  threshold: 80,
  channels: [
    { type: 'slack', url: 'https://hooks.example/T0/SECRET' },
    { type: 'pagerduty', routingKey: 'ROUTING-KEY' },
  ],
  enabled: true,
  cooldownSeconds: 300,
  lastFiredAt: Date.UTC(2026, 0, 31),
  createdAt: 1,
  updatedAt: 1,
};

describe('alert CLI command', () => {
  beforeEach(() => {
    mockApiCall.mockReset();
  });

  it('shows help with -h', async () => {
    const ctx = makeCtx(['-h']);
    const code = await alertCommand.run(ctx);
    expect(code).toBe(0);
    expect(ctx.out).toContain('Usage:');
    expect(ctx.out).toContain('rules');
    expect(ctx.out).toContain('show');
  });

  it('shows help with --help', async () => {
    const ctx = makeCtx(['--help']);
    const code = await alertCommand.run(ctx);
    expect(code).toBe(0);
    expect(ctx.out).toContain('Usage:');
  });

  it('returns error for unknown subcommand', async () => {
    const ctx = makeCtx(['unknown']);
    const code = await alertCommand.run(ctx);
    expect(code).toBe(1);
    expect(ctx.err).toContain('Unknown subcommand');
  });

  it('returns error for no subcommand', async () => {
    const ctx = makeCtx([]);
    const code = await alertCommand.run(ctx);
    expect(code).toBe(1);
  });

  // ── rules ───────────────────────────────────────────────────────────────

  describe('rules', () => {
    it('displays alert rules', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          rules: [
            { id: 'r1', name: 'High CPU', enabled: true },
            { id: 'r2', name: 'Disk Full', enabled: false },
          ],
          total: 1200,
        },
      } as any);
      const ctx = makeCtx(['rules']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Alert Rules');
      expect(ctx.out).toContain('r1');
      expect(ctx.out).toContain('High CPU');
      expect(ctx.out).toContain('enabled');
      expect(ctx.out).toContain('disabled');
      expect(ctx.out).toContain('(2 of 1200)');
      expect(mockApiCall.mock.calls[0]?.[1]).toBe('/api/v1/alerts/rules?limit=1000');
    });

    it('shows empty message when no rules', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { rules: [] },
      } as any);
      const ctx = makeCtx(['rules']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('No alert rules configured');
    });

    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { rules: [{ id: 'r1', name: 'Test' }] },
      } as any);
      const ctx = makeCtx(['--json', 'rules']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ rules: [{ id: 'r1', name: 'Test' }] });
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({
        ok: false,
        status: 401,
        data: { error: 'Unauthorized', message: 'Missing authentication credentials' },
      });
      const ctx = makeCtx(['rules']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to fetch alert rules: Missing authentication credentials');
    });
  });

  // ── show ────────────────────────────────────────────────────────────────

  describe('show', () => {
    it('displays alert rule details', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { rule: RULE },
      } as any);
      const ctx = makeCtx(['show', 'r1']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Alert Rule');
      expect(ctx.out).toContain('r1');
      expect(ctx.out).toContain('High CPU');
      expect(ctx.out).toContain('yes');
      expect(ctx.out).toContain('resources.cpuPercent gt 80');
      expect(ctx.out).toContain('slack, pagerduty');
      expect(ctx.out).toContain('2026-01-31');
      expect(ctx.out).not.toMatch(/Severity|undefined|SECRET|ROUTING-KEY/);
    });

    it('encodes the ID', async () => {
      mockApiCall.mockResolvedValue({ ok: false, status: 404, data: null });
      await alertCommand.run(makeCtx(['show', 'a/b']));
      expect(mockApiCall.mock.calls[0]?.[1]).toBe('/api/v1/alerts/rules/a%2Fb');
    });

    it('shows disabled rule status', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          rule: { ...RULE, enabled: false, channels: [], lastFiredAt: undefined },
        },
      } as any);
      const ctx = makeCtx(['show', 'r2']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toMatch(/Enabled: .*no/);
      expect(ctx.out).toMatch(/Channels: +none/);
      expect(ctx.out).toMatch(/Last fired: +n\/a/);
    });

    it('requires id argument', async () => {
      const ctx = makeCtx(['show']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: { error: 'not found' } } as any);
      const ctx = makeCtx(['show', 'bad-id']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to fetch alert rule');
    });

    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { rule: { id: 'r1', name: 'Test' } },
      } as any);
      const ctx = makeCtx(['--json', 'show', 'r1']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ rule: { id: 'r1', name: 'Test' } });
    });
  });

  // ── test ────────────────────────────────────────────────────────────────

  describe('test', () => {
    const metrics = { resources: { cpuPercent: 93 } };
    const answers = (result: object) =>
      mockApiCall
        .mockResolvedValueOnce({ ok: true, status: 200, data: metrics })
        .mockResolvedValueOnce({ ok: true, status: 200, data: result });

    it('tests an alert rule against the current metrics', async () => {
      answers({ fired: true, value: 93 });
      const ctx = makeCtx(['test', 'r1', '--token', 'tok']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Test Result');
      expect(ctx.out).toContain('r1');
      expect(ctx.out).toContain('fired');
      expect(ctx.out).not.toContain('not fired');
      expect(ctx.out).toContain('93');
      expect(mockApiCall).toHaveBeenNthCalledWith(1, expect.any(String), '/api/v1/metrics', {
        token: 'tok',
      });
      expect(mockApiCall).toHaveBeenNthCalledWith(
        2,
        expect.any(String),
        '/api/v1/alerts/rules/r1/test',
        { method: 'POST', token: 'tok', body: metrics }
      );
    });

    it('says when the metrics have no value for the rule', async () => {
      answers({ fired: false, value: null });
      const ctx = makeCtx(['test', 'r1']);
      expect(await alertCommand.run(ctx)).toBe(0);
      expect(ctx.out).toContain('Value:   none');
    });

    it('fails without the metrics', async () => {
      mockApiCall.mockResolvedValue({ ok: false, status: 403, data: { message: 'Forbidden' } });
      const ctx = makeCtx(['test', 'r1']);
      expect(await alertCommand.run(ctx)).toBe(1);
      expect(ctx.err).toContain('Failed to fetch the metrics: Forbidden');
      expect(mockApiCall).toHaveBeenCalledTimes(1);
    });

    it('displays not fired status', async () => {
      answers({ fired: false, value: 12 });
      const ctx = makeCtx(['test', 'r1']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('not fired');
    });

    it('requires id argument', async () => {
      const ctx = makeCtx(['test']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });

    it('handles API error', async () => {
      mockApiCall
        .mockResolvedValueOnce({ ok: true, status: 200, data: metrics })
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          data: { error: 'Not Found', message: 'Alert rule not found' },
        });
      const ctx = makeCtx(['test', 'bad-id']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to test alert rule: Alert rule not found');
    });

    it('outputs JSON with --json', async () => {
      answers({ fired: true, value: 93 });
      const ctx = makeCtx(['--json', 'test', 'r1']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ fired: true, value: 93 });
    });
  });

  // ── delete ──────────────────────────────────────────────────────────────

  describe('delete', () => {
    it('deletes an alert rule', async () => {
      mockApiCall.mockResolvedValue({ ok: true, status: 204, data: '' });
      const ctx = makeCtx(['delete', 'r1']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Deleted alert rule r1');
    });

    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({ ok: true, status: 204, data: '' });
      const ctx = makeCtx(['delete', 'r1', '--json']);
      expect(await alertCommand.run(ctx)).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ deleted: true });
    });

    it('requires id argument', async () => {
      const ctx = makeCtx(['delete']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: { error: 'not found' } } as any);
      const ctx = makeCtx(['delete', 'bad-id']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to delete alert rule');
    });
  });

  // ── error catch block ─────────────────────────────────────────────────

  describe('error handling', () => {
    it('catches thrown errors', async () => {
      mockApiCall.mockRejectedValue(new Error('Network error'));
      const ctx = makeCtx(['rules']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Network error');
    });

    it('catches non-Error thrown values', async () => {
      mockApiCall.mockRejectedValue('string error');
      const ctx = makeCtx(['rules']);
      const code = await alertCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('string error');
    });
  });
});
