import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionTrace } from '@secureyeoman/shared';
import { registerReplayRoutes, type ReplayRouteOptions } from '../../agent-replay/replay-routes.js';
import { runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import { replayCommand } from './replay.js';

const trace = (over: Partial<ExecutionTrace> = {}): ExecutionTrace => ({
  id: '019a0000-0000-7000-8000-00000000000a',
  personalityName: 'Friday',
  model: 'claude-x',
  provider: 'anthropic',
  input: 'question',
  output: 'answer',
  steps: [
    {
      type: 'tool_call',
      index: 0,
      startedAt: 0,
      durationMs: 5,
      toolName: 'web_search',
      args: { q: 'a' },
      result: 'r',
      isError: false,
      blocked: false,
    } as ExecutionTrace['steps'][number],
  ],
  totalDurationMs: 2400,
  totalInputTokens: 1000,
  totalOutputTokens: 500,
  totalCostUsd: 0.03,
  toolIterations: 1,
  success: true,
  tags: [],
  isReplay: false,
  createdAt: Date.UTC(2026, 2, 8),
  tenantId: 'default',
  ...over,
});

const A = trace();
const B = trace({
  id: '019a0000-0000-7000-8000-00000000000b',
  output: 'other',
  steps: [],
  success: false,
  errorMessage: 'provider down',
  totalDurationMs: 3000,
  totalInputTokens: 900,
  totalCostUsd: 0.02,
  isReplay: true,
  sourceTraceId: A.id,
});

const store = {
  listTraces: vi.fn(async () => ({ items: [A, B], total: 2 })),
  getTrace: vi.fn(async (id: string) => [A, B].find((t) => t.id === id) ?? null),
  getReplayChain: vi.fn(async (id: string) => (id === B.id ? [A, B] : [])),
  deleteTrace: vi.fn(async (id: string) => id === A.id),
};

let server: Answer;
beforeEach(async () => {
  vi.clearAllMocks();
  const app = Fastify();
  registerReplayRoutes(app, {
    traceStore: store,
    replayEngine: {},
  } as unknown as ReplayRouteOptions);
  await app.ready();
  server = servedBy(app);
});

const replay = (...argv: string[]) => runCommand(replayCommand, argv, server);

describe('replay', () => {
  it.each(['-h', '--help'])('shows help with %s', async (flag) => {
    const { code, out } = await replay(flag);
    expect(code).toBe(0);
    expect(out).toContain('Usage:');
  });

  it('refuses an unknown or a missing subcommand', async () => {
    expect((await replay('unknown')).err).toContain('Unknown subcommand: unknown');
    expect((await replay()).code).toBe(1);
  });

  it.each([['show'], ['summary'], ['chain'], ['delete'], ['diff'], ['diff', 'a']])(
    'asks for the trace ID that is missing: %s %s',
    async (...argv) => {
      const { code, err, requests } = await replay(...argv);
      expect(code).toBe(1);
      expect(err).toContain('Usage');
      expect(requests).toEqual([]);
    }
  );

  it('lists traces with the IDs that the other subcommands take', async () => {
    const { code, out } = await replay('list');
    expect(code).toBe(0);
    expect(out).toContain('Agent Traces (2)');
    expect(out).toContain(`${A.id}  succeeded  anthropic/claude-x  2026-03-08 00:00:00`);
    expect(out).toContain(`${B.id}  failed`);
  });

  it('says how much of the list is shown, and passes the limit on', async () => {
    store.listTraces.mockResolvedValueOnce({ items: [A], total: 320 });
    const { out } = await replay('list', '--limit', '1');
    expect(out).toContain('(1 of 320)');
    expect(store.listTraces).toHaveBeenCalledWith(expect.objectContaining({ limit: 1 }));
  });

  it('says that there are no traces', async () => {
    store.listTraces.mockResolvedValueOnce({ items: [], total: 0 });
    expect((await replay('list')).out).toContain('No traces found');
    // As sy-core answers.
    const { code, out } = await runCommand(replayCommand, ['list'], () => []);
    expect({ code, out }).toEqual({ code: 0, out: '  No traces found.\n' });
  });

  it('prints the answer with --json', async () => {
    expect(JSON.parse((await replay('list', '--json')).out).items).toHaveLength(2);
    expect(JSON.parse((await replay('delete', A.id, '--json')).out)).toEqual({ ok: true });
  });

  it('shows a trace', async () => {
    const { out } = await replay('show', B.id);
    expect(out).toContain('Friday');
    expect(out).toContain('failed');
    expect(out).toContain('provider down');
    expect((await replay('show', A.id)).out).toContain('0. tool_call web_search');
  });

  it('shows cost, duration and tools in the summary', async () => {
    const { out } = await replay('summary', A.id);
    expect(out).toContain('Tokens:    1500');
    expect(out).toContain('Cost:      $0.0300');
    expect(out).toContain('Duration:  2400ms');
    expect(out).toContain('Tools:     web_search');
  });

  it('shows the outcome of each trace of a chain', async () => {
    const { out } = await replay('chain', B.id);
    expect(out).toContain('Replay Chain (2 entries)');
    expect(out).toContain(`${A.id}  succeeded  2026-03-08 00:00:00`);
    expect(out).toContain(`${B.id}  failed`);
  });

  it('does not take the empty chain of an unknown trace for an answer', async () => {
    const { code, err } = await replay('chain', 'nope');
    expect(code).toBe(1);
    expect(err).toContain('Trace not found: nope');
  });

  it('shows what differs between two traces', async () => {
    const { out } = await replay('diff', A.id, B.id);
    expect(out).toContain('Output:    differs');
    expect(out).toContain('Duration:  +600ms');
    expect(out).toContain('Tokens:    -100');
    expect(out).toContain('Cost:      -0.0100 USD');
    expect(out).toContain('Steps:     1 of 1 differ');
    expect(out).toContain('Only in A: Tool: web_search');
    expect(out).toContain('web_search removed in b');
  });

  it('deletes a trace', async () => {
    const { code, out } = await replay('delete', A.id);
    expect(code).toBe(0);
    expect(out).toContain(`Deleted trace ${A.id}`);
  });

  it('shows the reason of the server', async () => {
    const { code, err } = await replay('show', 'a/b?c');
    expect(store.getTrace).toHaveBeenCalledWith('a/b?c');
    expect(code).toBe(1);
    expect(err).toContain('Failed to fetch trace: Trace not found (HTTP 404)');
  });

  it('reports a server that cannot be reached', async () => {
    const { code, err } = await runCommand(replayCommand, ['list'], () => {
      throw new Error('fetch failed');
    });
    expect(code).toBe(1);
    expect(err).toContain('is the server running?');
  });
});
