import { describe, it, expect, vi, beforeEach } from 'vitest';
import { auditCommand } from './audit.js';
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

const REPORT = {
  id: 'abc12345-1234-1234-1234-1234567890ab',
  tenantId: 'default',
  personalityId: null,
  scope: 'daily',
  startedAt: Date.UTC(2026, 2, 8, 3, 30),
  completedAt: Date.UTC(2026, 2, 8, 3, 31),
  preSnapshot: { totalMemories: 120, totalKnowledge: 7, byType: {}, avgImportance: 0.5 },
  postSnapshot: { totalMemories: 90, totalKnowledge: 8, byType: {}, avgImportance: 0.6 },
  compressionSummary: {
    candidatesFound: 40,
    memoriesCompressed: 30,
    memoriesArchived: 30,
    compressionRatio: 0.4,
    qualityChecksPassed: 1,
    qualityChecksFailed: 0,
    errors: ['one group could not be compressed'],
  },
  reorganizationSummary: null,
  maintenanceSummary: { expiredPruned: 3, decayApplied: 0, duplicatesRemoved: 2 },
  status: 'completed',
  approvedBy: null,
  approvedAt: null,
  error: null,
};

describe('audit CLI command', () => {
  beforeEach(() => {
    mockApiCall.mockReset();
  });

  it('shows help with -h', async () => {
    const ctx = makeCtx(['-h']);
    const code = await auditCommand.run(ctx);
    expect(code).toBe(0);
    expect(ctx.out).toContain('Usage:');
    expect(ctx.out).toContain('reports');
    expect(ctx.out).toContain('approve');
  });

  it('shows help with --help', async () => {
    const ctx = makeCtx(['--help']);
    const code = await auditCommand.run(ctx);
    expect(code).toBe(0);
    expect(ctx.out).toContain('Usage:');
  });

  it('returns error for unknown subcommand', async () => {
    const ctx = makeCtx(['unknown']);
    const code = await auditCommand.run(ctx);
    expect(code).toBe(1);
    expect(ctx.err).toContain('Unknown subcommand');
  });

  it('returns error for no subcommand', async () => {
    const ctx = makeCtx([]);
    const code = await auditCommand.run(ctx);
    expect(code).toBe(1);
  });

  // ── reports ─────────────────────────────────────────────────────────────

  describe('reports', () => {
    it('displays reports', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          reports: [
            REPORT,
            { ...REPORT, id: 'def12345', status: 'failed', scope: 'weekly' },
            { ...REPORT, id: 'ghi12345', status: 'pending_approval', scope: 'monthly' },
          ],
        },
      } as any);
      const ctx = makeCtx(['reports']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Audit Reports');
      expect(ctx.out).toContain('completed');
      expect(ctx.out).toContain('failed');
      expect(ctx.out).toContain('pending_approval');
      expect(ctx.out).toContain('2026-03-08 03:30:00');
      // show and approve need the whole ID.
      expect(ctx.out).toContain(REPORT.id);
      expect(mockApiCall.mock.calls[0]?.[1]).toBe('/api/v1/brain/audit/reports?limit=200');
    });

    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { reports: [{ id: 'r1', status: 'passed' }] },
      } as any);
      const ctx = makeCtx(['--json', 'reports']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ reports: [{ id: 'r1', status: 'passed' }] });
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({
        ok: false,
        status: 401,
        data: { error: 'Unauthorized', message: 'Missing authentication credentials' },
      });
      const ctx = makeCtx(['reports']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain(
        'Failed to fetch audit reports: Missing authentication credentials'
      );
    });

    it('shows empty state when no reports', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { reports: [] },
      } as any);
      const ctx = makeCtx(['reports']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('No audit reports found');
    });
  });

  // ── show ──────────────────────────────────────────────────────────────

  describe('show', () => {
    it('displays a specific report', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          report: REPORT,
        },
      } as any);
      const ctx = makeCtx(['show', 'abc12345']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Audit Report');
      expect(ctx.out).toContain('abc12345');
      expect(ctx.out).toContain('completed');
      expect(ctx.out).toContain('2026-03-08 03:31:00');
      expect(ctx.out).toContain('120 memories, 7 knowledge entries');
      expect(ctx.out).toContain('90 memories, 8 knowledge entries');
      expect(ctx.out).toContain('30 of 40 candidates');
      expect(ctx.out).toContain('3 expired and 2 duplicates removed');
      expect(ctx.out).toContain('one group could not be compressed');
      expect(ctx.out).not.toContain('undefined');
    });

    it('displays a report that failed early', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        status: 200,
        data: {
          report: {
            ...REPORT,
            status: 'failed',
            error: 'database gone',
            postSnapshot: null,
            compressionSummary: null,
            maintenanceSummary: null,
          },
        },
      });
      const ctx = makeCtx(['show', 'a/b']);
      expect(await auditCommand.run(ctx)).toBe(0);
      expect(ctx.out).toContain('database gone');
      expect(mockApiCall.mock.calls[0]?.[1]).toBe('/api/v1/brain/audit/reports/a%2Fb');
    });

    it('requires an id', async () => {
      const ctx = makeCtx(['show']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: { error: 'not found' } } as any);
      const ctx = makeCtx(['show', 'bad-id']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to fetch report');
    });
  });

  // ── run ───────────────────────────────────────────────────────────────

  describe('run', () => {
    const answer = (report: object) =>
      mockApiCall.mockResolvedValue({
        ok: true,
        status: 200,
        data: { report: { ...REPORT, ...report } },
      });

    it('runs an audit and waits for it', async () => {
      answer({});
      const ctx = makeCtx(['run']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain(REPORT.id);
      expect(ctx.out).toContain('completed');
      expect(ctx.out).toContain('daily');
      expect(mockApiCall.mock.calls[0]?.[2]?.timeoutMs).toBeGreaterThan(60_000);
    });

    it('runs an audit with --scope', async () => {
      answer({ scope: 'weekly', status: 'pending_approval' });
      const ctx = makeCtx(['run', '--scope', 'weekly']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(0);
      expect(mockApiCall.mock.calls[0]?.[2]?.body).toEqual({ scope: 'weekly' });
      expect(ctx.out).toContain(`secureyeoman audit approve ${REPORT.id}`);
    });

    it.each([[['run']], [['run', '--json']]])(
      'fails when the audit failed, with %j',
      async (argv) => {
        answer({ status: 'failed', error: 'database gone' });
        const ctx = makeCtx(argv);
        expect(await auditCommand.run(ctx)).toBe(1);
        expect(ctx.out + ctx.err).toContain('database gone');
      }
    );

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: { error: 'forbidden' } } as any);
      const ctx = makeCtx(['run']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to run audit');
    });
  });

  // ── schedule ──────────────────────────────────────────────────────────

  describe('schedule', () => {
    it('displays schedule', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          schedules: { daily: '30 3 * * *', weekly: '0 4 * * 0', monthly: '0 5 1 * *' },
        },
      } as any);
      const ctx = makeCtx(['schedule']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Audit Schedule');
      expect(ctx.out).toContain('30 3 * * *');
      expect(ctx.out).toContain('0 4 * * 0');
      expect(ctx.out).toContain('0 5 1 * *');
    });

    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { schedules: { daily: '30 3 * * *' } },
      } as any);
      const ctx = makeCtx(['--json', 'schedule']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ schedules: { daily: '30 3 * * *' } });
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: null } as any);
      const ctx = makeCtx(['schedule']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to fetch audit schedule');
    });
  });

  // ── health ────────────────────────────────────────────────────────────

  describe('health', () => {
    it('displays health metrics', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          health: {
            healthScore: 88,
            totalMemories: 1234,
            totalKnowledge: 56,
            avgImportance: 0.612,
            expiringWithin7Days: 9,
            lowImportanceRatio: 0.125,
            duplicateEstimate: 0,
            lastAuditAt: Date.UTC(2026, 2, 8, 2),
            lastAuditScope: 'weekly',
            compressionSavings: 0,
          },
        },
      } as any);
      const ctx = makeCtx(['health']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Memory Health');
      expect(ctx.out).toContain('88 of 100');
      expect(ctx.out).toContain('1234');
      expect(ctx.out).toContain('0.612');
      expect(ctx.out).toContain('13%');
      expect(ctx.out).toContain('2026-03-08 02:00:00 (weekly)');
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: null } as any);
      const ctx = makeCtx(['health']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to fetch health metrics');
    });
  });

  // ── approve ───────────────────────────────────────────────────────────

  describe('approve', () => {
    it('approves a report', async () => {
      mockApiCall.mockResolvedValue({ ok: true, status: 200, data: { report: REPORT } });
      const ctx = makeCtx(['approve', 'abc12345-1234']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Approved abc12345-1234');
    });

    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({ ok: true, status: 200, data: { report: REPORT } });
      const ctx = makeCtx(['approve', 'abc12345-1234', '--json']);
      expect(await auditCommand.run(ctx)).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ report: REPORT });
    });

    it('requires an id', async () => {
      const ctx = makeCtx(['approve']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: { error: 'not found' } } as any);
      const ctx = makeCtx(['approve', 'bad-id']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to approve report');
    });
  });

  // ── error catch block ────────────────────────────────────────────────

  describe('error handling', () => {
    it('catches thrown errors', async () => {
      mockApiCall.mockRejectedValue(new Error('Network error'));
      const ctx = makeCtx(['reports']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Network error');
    });

    it('catches non-Error thrown values', async () => {
      mockApiCall.mockRejectedValue('string error');
      const ctx = makeCtx(['reports']);
      const code = await auditCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('string error');
    });
  });
});
