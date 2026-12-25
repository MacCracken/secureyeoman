import { describe, it, expect, vi, beforeEach } from 'vitest';
import { chaosCommand } from './chaos.js';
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

const EXPERIMENT = {
  id: 'chaos-1700000000000-ab12',
  name: 'Slow search',
  description: '',
  status: 'draft',
  rules: [
    {
      id: 'r1',
      name: 'slow',
      targetType: 'ai_provider',
      targetId: 'openai',
      fault: { type: 'latency', minMs: 1, maxMs: 2 },
      probability: 1,
      enabled: true,
    },
    {
      id: 'r2',
      name: 'down',
      targetType: 'integration',
      targetId: 'slack',
      fault: { type: 'dependency_failure' },
      probability: 1,
      enabled: false,
    },
  ],
  durationMs: 60000,
  createdAt: Date.UTC(2026, 2, 8),
};

const RESULT = {
  id: 'result-1',
  experimentId: EXPERIMENT.id,
  status: 'passed',
  startedAt: Date.UTC(2026, 2, 9),
  completedAt: Date.UTC(2026, 2, 9),
  durationMs: 1234,
  faultResults: [],
  steadyStateValidated: true,
  summary: "Experiment 'Slow search': passed. 1 faults injected, 1/1 recovered.",
  metrics: {},
};

describe('chaos CLI command', () => {
  beforeEach(() => {
    mockApiCall.mockReset();
  });

  it('shows help with -h', async () => {
    const ctx = makeCtx(['-h']);
    const code = await chaosCommand.run(ctx);
    expect(code).toBe(0);
    expect(ctx.out).toContain('Usage:');
    expect(ctx.out).toContain('list');
    expect(ctx.out).toContain('show');
    expect(ctx.out).toContain('run');
    expect(ctx.out).toContain('abort');
  });

  it('shows help with --help', async () => {
    const ctx = makeCtx(['--help']);
    const code = await chaosCommand.run(ctx);
    expect(code).toBe(0);
    expect(ctx.out).toContain('Usage:');
  });

  it('returns error for unknown subcommand', async () => {
    const ctx = makeCtx(['unknown']);
    const code = await chaosCommand.run(ctx);
    expect(code).toBe(1);
    expect(ctx.err).toContain('Unknown subcommand');
  });

  it('returns error for no subcommand', async () => {
    const ctx = makeCtx([]);
    const code = await chaosCommand.run(ctx);
    expect(code).toBe(1);
  });

  // ── list ────────────────────────────────────────────────────────────────

  describe('list', () => {
    it('displays experiments', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          items: [
            { ...EXPERIMENT, name: 'CPU stress', status: 'running' },
            { ...EXPERIMENT, id: 'chaos-2', name: 'Network partition', status: 'completed' },
          ],
          total: 260,
        },
      } as any);
      const ctx = makeCtx(['list']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Chaos Experiments');
      expect(ctx.out).toContain('CPU stress');
      expect(ctx.out).toContain('Network partition');
      expect(ctx.out).toContain('(2 of 260)');
      // The other subcommands need the whole ID.
      expect(ctx.out).toContain(EXPERIMENT.id);
      expect(mockApiCall.mock.calls[0]?.[1]).toBe('/api/v1/chaos/experiments?limit=200');
    });

    it('reads the bare array of sy-core', async () => {
      const data = [{ id: 'c1', name: 'Rusty', status: 'draft', target: 'db', faultType: 'error' }];
      mockApiCall.mockResolvedValue({ ok: true, status: 200, data });
      const ctx = makeCtx(['list']);
      expect(await chaosCommand.run(ctx)).toBe(0);
      expect(ctx.out).toContain('Rusty');
    });

    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { items: [{ id: 'e1', name: 'test', status: 'completed' }], total: 1 },
      } as any);
      const ctx = makeCtx(['--json', 'list']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({
        items: [{ id: 'e1', name: 'test', status: 'completed' }],
        total: 1,
      });
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({
        ok: false,
        status: 401,
        data: { error: 'Unauthorized', message: 'Missing authentication credentials' },
      });
      const ctx = makeCtx(['list']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to fetch experiments: Missing authentication credentials');
    });

    it('shows empty message when no experiments', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { items: [], total: 0 },
      } as any);
      const ctx = makeCtx(['list']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('No chaos experiments found');
    });
  });

  // ── show ────────────────────────────────────────────────────────────────

  describe('show', () => {
    it('displays experiment details', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: EXPERIMENT,
      } as any);
      const ctx = makeCtx(['show', 'abc12345-1234']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Experiment Details');
      expect(ctx.out).toContain('Slow search');
      expect(ctx.out).toContain('2026-03-08');
      expect(ctx.out).toContain('latency on ai_provider openai\n');
      expect(ctx.out).toMatch(/dependency_failure on integration slack.*disabled/);
    });

    it('displays an experiment of sy-core', async () => {
      const { rules: _rules, ...row } = EXPERIMENT;
      const data = { ...row, target: 'web-server', faultType: 'latency' };
      mockApiCall.mockResolvedValue({ ok: true, status: 200, data });
      const ctx = makeCtx(['show', 'a/b']);
      expect(await chaosCommand.run(ctx)).toBe(0);
      expect(ctx.out).toContain('latency on web-server');
      expect(mockApiCall.mock.calls[0]?.[1]).toBe('/api/v1/chaos/experiments/a%2Fb');
    });

    it('requires id', async () => {
      const ctx = makeCtx(['show']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: { error: 'not found' } } as any);
      const ctx = makeCtx(['show', 'bad-id']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to fetch experiment');
    });
  });

  // ── run ─────────────────────────────────────────────────────────────────

  describe('run', () => {
    it('executes experiment', async () => {
      mockApiCall.mockResolvedValue({ ok: true, status: 200, data: RESULT });
      const ctx = makeCtx(['run', 'abc12345-1234']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('passed');
      expect(ctx.out).toContain('1/1 recovered');
      expect(mockApiCall.mock.calls[0]?.[2]?.timeoutMs).toBeGreaterThan(60_000);
    });

    it.each([
      ['failed', []],
      ['failed', ['--json']],
      ['aborted', []],
    ])('fails when the experiment %s, with %j', async (status, flags) => {
      mockApiCall.mockResolvedValue({ ok: true, status: 200, data: { ...RESULT, status } });
      const ctx = makeCtx(['run', 'abc12345-1234', ...flags]);
      expect(await chaosCommand.run(ctx)).toBe(1);
      expect(ctx.out).toContain(status);
    });

    it('requires id', async () => {
      const ctx = makeCtx(['run']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: { error: 'conflict' } } as any);
      const ctx = makeCtx(['run', 'abc12345-1234']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to execute experiment');
    });
  });

  // ── abort ───────────────────────────────────────────────────────────────

  describe('abort', () => {
    it('aborts experiment', async () => {
      mockApiCall.mockResolvedValue({ ok: true, status: 200, data: { ok: true } });
      const ctx = makeCtx(['abort', 'abc12345-1234']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('aborted');
    });

    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({ ok: true, status: 200, data: { ok: true } });
      const ctx = makeCtx(['abort', 'abc12345-1234', '--json']);
      expect(await chaosCommand.run(ctx)).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ ok: true });
    });

    it('requires id', async () => {
      const ctx = makeCtx(['abort']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });
  });

  // ── results ─────────────────────────────────────────────────────────────

  describe('results', () => {
    it('displays results', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          items: [RESULT, { ...RESULT, status: 'failed', summary: 'nothing recovered' }],
          total: 2,
        },
      } as any);
      const ctx = makeCtx(['results', 'abc12345-1234']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Experiment Results');
      expect(ctx.out).toContain('passed');
      expect(ctx.out).toContain('2026-03-09');
      expect(ctx.out).toContain('1234ms');
      expect(ctx.out).toContain('1/1 recovered');
      expect(ctx.out).toContain('nothing recovered');
    });

    it.each([
      { items: [], total: 0 },
      { id: 'c1', status: 'draft', result: {} },
    ])('says when there are no results: %j', async (data) => {
      mockApiCall.mockResolvedValue({ ok: true, status: 200, data });
      const ctx = makeCtx(['results', 'abc12345-1234']);
      expect(await chaosCommand.run(ctx)).toBe(0);
      expect(ctx.out).toContain('No results found');
    });

    it('requires id', async () => {
      const ctx = makeCtx(['results']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });
  });

  // ── status ──────────────────────────────────────────────────────────────

  describe('status', () => {
    it('displays status', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { enabled: true, runningExperiments: 2 },
      } as any);
      const ctx = makeCtx(['status']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Chaos System Status');
      expect(ctx.out).toContain('yes');
      expect(ctx.out).toMatch(/Running: +2/);
    });

    it('displays the status of sy-core', async () => {
      const data = { status: 'degraded', dbConnected: false, maxConcurrentExperiments: 2 };
      mockApiCall.mockResolvedValue({ ok: true, status: 200, data });
      const ctx = makeCtx(['status']);
      expect(await chaosCommand.run(ctx)).toBe(0);
      expect(ctx.out).toContain('degraded');
      expect(ctx.out).not.toContain('Enabled');
    });

    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { enabled: true, runningExperiments: 0 },
      } as any);
      const ctx = makeCtx(['--json', 'status']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({
        enabled: true,
        runningExperiments: 0,
      });
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: null } as any);
      const ctx = makeCtx(['status']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to fetch chaos status');
    });
  });

  // ── error catch block ─────────────────────────────────────────────────

  describe('error handling', () => {
    it('catches thrown errors', async () => {
      mockApiCall.mockRejectedValue(new Error('Network error'));
      const ctx = makeCtx(['list']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Network error');
    });

    it('catches non-Error thrown values', async () => {
      mockApiCall.mockRejectedValue('string error');
      const ctx = makeCtx(['list']);
      const code = await chaosCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('string error');
    });
  });
});
