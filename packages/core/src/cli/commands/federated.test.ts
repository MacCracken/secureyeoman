import { describe, it, expect, vi, beforeEach } from 'vitest';
import { federatedCommand } from './federated.js';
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

const SESSION = {
  id: 'fl-1700000000000-ab12',
  name: 'Train v1',
  description: '',
  modelId: 'llama-3',
  aggregationStrategy: 'fedavg',
  minParticipants: 2,
  maxRounds: 40,
  currentRound: 7,
  status: 'active',
  participantIds: ['fp-1', 'fp-2', 'fp-3'],
  createdAt: Date.UTC(2026, 2, 8),
  updatedAt: Date.UTC(2026, 2, 8),
  tenantId: 'default',
};

describe('federated CLI command', () => {
  beforeEach(() => {
    mockApiCall.mockReset();
  });

  it('shows help with -h', async () => {
    const ctx = makeCtx(['-h']);
    const code = await federatedCommand.run(ctx);
    expect(code).toBe(0);
    expect(ctx.out).toContain('Usage:');
    expect(ctx.out).toContain('sessions');
    expect(ctx.out).toContain('participants');
  });

  it('shows help with --help', async () => {
    const ctx = makeCtx(['--help']);
    const code = await federatedCommand.run(ctx);
    expect(code).toBe(0);
    expect(ctx.out).toContain('Usage:');
  });

  it('returns error for unknown subcommand', async () => {
    const ctx = makeCtx(['unknown']);
    const code = await federatedCommand.run(ctx);
    expect(code).toBe(1);
    expect(ctx.err).toContain('Unknown subcommand');
  });

  it('returns error for no subcommand', async () => {
    const ctx = makeCtx([]);
    const code = await federatedCommand.run(ctx);
    expect(code).toBe(1);
  });

  // ── sessions ────────────────────────────────────────────────────────────

  describe('sessions', () => {
    it('displays sessions', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          items: [SESSION, { ...SESSION, id: 'fl-2', status: 'paused', name: 'Train v2' }],
          total: 260,
        },
      } as any);
      const ctx = makeCtx(['sessions']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Federated Learning Sessions');
      expect(ctx.out).toContain('Train v1');
      expect(ctx.out).toContain('active');
      expect(ctx.out).toContain('(2 of 260)');
      // The other subcommands need the whole ID.
      expect(ctx.out).toContain(SESSION.id);
      expect(mockApiCall.mock.calls[0]?.[1]).toBe('/api/v1/federated/sessions?limit=200');
    });

    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { items: [{ id: 's1', status: 'active' }] },
      } as any);
      const ctx = makeCtx(['--json', 'sessions']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ items: [{ id: 's1', status: 'active' }] });
    });

    it('handles empty sessions', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { items: [], total: 0 },
      } as any);
      const ctx = makeCtx(['sessions']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('No federated learning sessions');
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({
        ok: false,
        status: 401,
        data: { error: 'Unauthorized', message: 'Missing authentication credentials' },
      });
      const ctx = makeCtx(['sessions']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to fetch sessions: Missing authentication credentials');
    });
  });

  // ── show ────────────────────────────────────────────────────────────────

  describe('show', () => {
    it('displays session details', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: SESSION,
      } as any);
      const ctx = makeCtx(['show', 'abc12345-1234']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Session Details');
      expect(ctx.out).toContain('Train v1');
      expect(ctx.out).toContain('active');
      expect(ctx.out).toContain('Participants: 3');
      expect(ctx.out).toContain('7 of 40');
      expect(ctx.out).toContain('2026-03-08');
    });

    it('encodes the session ID', async () => {
      mockApiCall.mockResolvedValue({ ok: false, status: 404, data: null });
      await federatedCommand.run(makeCtx(['show', 'a/b']));
      expect(mockApiCall.mock.calls[0]?.[1]).toBe('/api/v1/federated/sessions/a%2Fb');
    });

    it('requires sessionId', async () => {
      const ctx = makeCtx(['show']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: { error: 'not found' } } as any);
      const ctx = makeCtx(['show', 'bad-id']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to fetch session');
    });

    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { id: 's1', status: 'active' },
      } as any);
      const ctx = makeCtx(['--json', 'show', 's1']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ id: 's1', status: 'active' });
    });
  });

  it.each([
    ['pause', { ...SESSION, status: 'paused' }],
    ['resume', SESSION],
    ['cancel', { ok: true }],
  ])('outputs JSON with %s --json', async (sub, data) => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, data });
    const ctx = makeCtx([sub, SESSION.id, '--json']);
    expect(await federatedCommand.run(ctx)).toBe(0);
    expect(JSON.parse(ctx.out)).toEqual(data);
    expect(mockApiCall.mock.calls[0]?.[1]).toBe(`/api/v1/federated/sessions/${SESSION.id}/${sub}`);
  });

  // ── pause ───────────────────────────────────────────────────────────────

  describe('pause', () => {
    it('pauses a session', async () => {
      mockApiCall.mockResolvedValue({ ok: true, data: {} } as any);
      const ctx = makeCtx(['pause', 'abc12345-1234']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Paused');
    });

    it('requires sessionId', async () => {
      const ctx = makeCtx(['pause']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: { error: 'conflict' } } as any);
      const ctx = makeCtx(['pause', 'abc12345-1234']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to pause session');
    });
  });

  // ── resume ──────────────────────────────────────────────────────────────

  describe('resume', () => {
    it('resumes a session', async () => {
      mockApiCall.mockResolvedValue({ ok: true, data: {} } as any);
      const ctx = makeCtx(['resume', 'abc12345-1234']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Resumed');
    });

    it('requires sessionId', async () => {
      const ctx = makeCtx(['resume']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });
  });

  // ── cancel ──────────────────────────────────────────────────────────────

  describe('cancel', () => {
    it('cancels a session', async () => {
      mockApiCall.mockResolvedValue({ ok: true, data: {} } as any);
      const ctx = makeCtx(['cancel', 'abc12345-1234']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Cancelled');
    });

    it('requires sessionId', async () => {
      const ctx = makeCtx(['cancel']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });
  });

  // ── participants ────────────────────────────────────────────────────────

  describe('participants', () => {
    it('displays participants', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          items: [{ id: 'fp-1700000000000-ab', peerId: 'x', status: 'active', name: 'Node A' }],
          total: 730,
        },
      } as any);
      const ctx = makeCtx(['participants']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Registered Participants');
      expect(ctx.out).toContain('Node A');
      expect(ctx.out).toContain('fp-1700000000000-ab');
      expect(ctx.out).toContain('(1 of 730)');
    });

    it('handles empty participants', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { items: [], total: 0 },
      } as any);
      const ctx = makeCtx(['participants']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('No registered participants');
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: null } as any);
      const ctx = makeCtx(['participants']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to fetch participants');
    });

    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { items: [{ id: 'p1', name: 'Node A' }] },
      } as any);
      const ctx = makeCtx(['--json', 'participants']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ items: [{ id: 'p1', name: 'Node A' }] });
    });
  });

  // ── rounds ──────────────────────────────────────────────────────────────

  describe('rounds', () => {
    it('displays rounds', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: {
          items: [
            {
              id: 'fr-1',
              roundNumber: 1,
              status: 'training',
              participantIds: ['a', 'b', 'c'],
              updatesReceived: 1,
              updatesRequired: 2,
            },
            {
              id: 'fr-2',
              roundNumber: 2,
              status: 'failed',
              participantIds: [],
              updatesReceived: 0,
              updatesRequired: 2,
            },
          ],
          total: 2,
        },
      } as any);
      const ctx = makeCtx(['rounds', 'abc12345-1234']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('Training Rounds');
      expect(ctx.out).toContain('Round 1');
      expect(ctx.out).toContain('training');
      expect(ctx.out).toContain('participants: 3  updates: 1 of 2');
      expect(ctx.out).toContain('failed');
    });

    it('requires sessionId', async () => {
      const ctx = makeCtx(['rounds']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Usage');
    });

    it('handles empty rounds', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { items: [], total: 0 },
      } as any);
      const ctx = makeCtx(['rounds', 'abc12345-1234']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.out).toContain('No training rounds');
    });

    it('outputs JSON with --json', async () => {
      mockApiCall.mockResolvedValue({
        ok: true,
        data: { items: [{ roundNumber: 1, status: 'active' }] },
      } as any);
      const ctx = makeCtx(['--json', 'rounds', 'abc12345-1234']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(0);
      expect(JSON.parse(ctx.out)).toEqual({ items: [{ roundNumber: 1, status: 'active' }] });
    });

    it('handles API error', async () => {
      mockApiCall.mockResolvedValue({ ok: false, data: { error: 'not found' } } as any);
      const ctx = makeCtx(['rounds', 'bad-id']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Failed to fetch rounds');
    });
  });

  // ── error catch block ─────────────────────────────────────────────────

  describe('error handling', () => {
    it('catches thrown errors', async () => {
      mockApiCall.mockRejectedValue(new Error('Network error'));
      const ctx = makeCtx(['sessions']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('Network error');
    });

    it('catches non-Error thrown values', async () => {
      mockApiCall.mockRejectedValue('string error');
      const ctx = makeCtx(['sessions']);
      const code = await federatedCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.err).toContain('string error');
    });
  });
});
