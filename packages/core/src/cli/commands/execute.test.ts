import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerExecutionRoutes } from '../../execution/execution-routes.js';
import { ApprovalRequiredError, type CodeExecutionManager } from '../../execution/manager.js';
import { runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import { executeCommand } from './execute.js';

const ID = '019a0000-0000-7000-8000-000000000001';
const SESSION = '019a0000-0000-7000-8000-000000000002';
const result = {
  id: ID,
  sessionId: SESSION,
  exitCode: 0,
  stdout: 'Hello\n',
  stderr: '',
  duration: 50,
  truncated: false,
};

const manager = {
  execute: vi.fn(async () => result),
  listSessions: vi.fn(async () => ({
    sessions: [
      {
        id: SESSION,
        runtime: 'node',
        status: 'active',
        createdAt: Date.UTC(2026, 0, 2),
        lastActivity: 0,
      },
    ],
    total: 1,
  })),
  getExecutionHistory: vi.fn(async () => ({ executions: [result], total: 120 })),
  approve: vi.fn(async (id: string) => (id === 'a/1' ? { id, status: 'approved' } : null)),
  reject: vi.fn(async (id: string) => (id === 'a/1' ? { id, status: 'rejected' } : null)),
};

let server: Answer;
beforeEach(async () => {
  vi.clearAllMocks();
  const app = Fastify();
  registerExecutionRoutes(app, { executionManager: manager as unknown as CodeExecutionManager });
  await app.ready();
  server = servedBy(app);
});

const execute = (...argv: string[]) => runCommand(executeCommand, argv, server);
const RUN = ['run', '--runtime', 'node', '--code', 'console.log("Hello")'];

describe('execute', () => {
  it.each([['--help'], []])('shows help: %s', async (...argv) => {
    const { code, out } = await execute(...argv);
    expect(code).toBe(0);
    expect(out).toContain('--runtime');
  });

  it('sends the token with every request', async () => {
    for (const argv of [RUN, ['sessions'], ['history'], ['approve', 'a/1'], ['reject', 'a/1']]) {
      const { code, requests } = await execute(...argv, '--token', 'jwt');
      expect(code, argv[0]).toBe(0);
      expect(requests[0]!.headers.Authorization, argv[0]).toBe('Bearer jwt');
    }
  });

  it('runs code in the session that is given', async () => {
    const { code, out } = await execute(...RUN, '--session', SESSION);
    expect(manager.execute).toHaveBeenCalledWith({
      runtime: 'node',
      code: 'console.log("Hello")',
      sessionId: SESSION,
    });
    expect(code).toBe(0);
    expect(out).toContain('Hello');
    expect(out).toContain('Exit code: 0 (50ms)');
    expect(out).toContain(`Session: ${SESSION}`);
  });

  it('fails when the code fails', async () => {
    manager.execute.mockResolvedValueOnce({ ...result, exitCode: 1, stderr: 'boom\n' });
    const { code, err } = await execute(...RUN);
    expect(code).toBe(1);
    expect(err).toContain('boom');
  });

  it('says that the code waits for an approval', async () => {
    manager.execute.mockRejectedValue(new ApprovalRequiredError('Needs approval', 'ap-1'));
    const plain = await execute(...RUN);
    expect(plain.code).toBe(1);
    expect(plain.out).not.toContain('undefined');
    expect(plain.err).toContain('Not executed: Needs approval');
    expect(plain.err).toContain('secureyeoman execute approve ap-1');
    const json = await execute(...RUN, '--json');
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toMatchObject({ approvalId: 'ap-1', status: 'pending_approval' });
    manager.execute.mockReset().mockResolvedValue(result);
  });

  it('shows why the server refuses', async () => {
    manager.execute.mockRejectedValueOnce(new Error('Code execution is disabled'));
    const { code, err } = await execute(...RUN);
    expect(code).toBe(1);
    expect(err).toBe('Execution failed: Code execution is disabled (HTTP 400)\n');
  });

  it('asks for what is missing', async () => {
    for (const argv of [['run', '--runtime', 'node'], ['approve'], ['reject']]) {
      const { code, err, requests } = await execute(...argv);
      expect(code).toBe(1);
      expect(err).toContain('Usage');
      expect(requests).toEqual([]);
    }
  });

  it('lists sessions with the IDs that --session takes', async () => {
    const { out, requests } = await execute('sessions', '--limit', '7');
    expect(out).toContain(SESSION);
    expect(out).toContain('2026-01-02 00:00:00');
    expect(requests[0]!.query).toEqual({ limit: '7' });
  });

  it('lists the history, and how much of it is shown', async () => {
    const { out, requests } = await execute('history');
    expect(out).toContain('Executions: 1 of 120');
    expect(out).toContain(ID);
    expect(out).toContain('50ms');
    expect(out).not.toContain('Invalid Date');
    expect(requests[0]!.query).toEqual({ limit: '50' });
  });

  it('approves and rejects by an encoded ID', async () => {
    expect((await execute('approve', 'a/1')).out).toContain('a/1 approved');
    expect((await execute('reject', 'a/1')).out).toContain('a/1 rejected');
    const missing = await execute('approve', 'nope');
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('Approval failed: Pending approval not found (HTTP 404)');
    expect((await execute('reject', 'nope')).err).toContain('Rejection failed');
  });

  it.each([['sessions'], ['history'], ['approve', 'a/1'], ['reject', 'a/1']])(
    'prints JSON with --json: %s',
    async (...argv) => {
      const { code, out } = await execute(...argv, '--json');
      expect(code).toBe(0);
      expect(() => JSON.parse(out)).not.toThrow();
    }
  );

  it('refuses an unknown subcommand', async () => {
    const { code, err } = await execute('unknown');
    expect(code).toBe(1);
    expect(err).toContain('Unknown subcommand');
  });
});
