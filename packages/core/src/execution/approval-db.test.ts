/** Needs PostgreSQL, see vitest.db.config.ts. */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { ExecutionConfigSchema } from '@secureyeoman/shared';
import { setupTestDb, truncateAllTables } from '../test-setup.js';
import { getPool } from '../storage/pg-pool.js';
import { CodeExecutionManager } from './manager.js';
import { registerExecutionRoutes } from './execution-routes.js';
import { ExecutionStorage } from './storage.js';

const logger = { debug: vi.fn(), warn: vi.fn() };

/** The routes as the gateway has them, on the real storage and a real `node` process. */
async function start(approvalPolicy?: 'first-time' | 'always' | 'none') {
  const executionManager = new CodeExecutionManager(
    ExecutionConfigSchema.parse({ enabled: true, approvalPolicy, allowedRuntimes: ['node'] }),
    {
      storage: new ExecutionStorage(),
      logger: logger as never,
      auditChain: { record: vi.fn() } as never,
      isAllowed: () => true,
    }
  );
  await executionManager.initialize();

  const app = Fastify();
  app.addHook('onRequest', async (request) => {
    request.authUser = { userId: String(request.headers['x-user']) } as never;
  });
  registerExecutionRoutes(app, { executionManager });

  return {
    async run(code: string, user = 'alice') {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/execution/run',
        headers: { 'x-user': user },
        payload: { runtime: 'node', code },
      });
      return res.json<{ stdout?: string; error?: string; approvalId?: string }>();
    },
    async decide(id: string | undefined, method: 'POST' | 'DELETE' = 'POST') {
      return (await app.inject({ method, url: `/api/v1/execution/approve/${id}` })).statusCode;
    },
  };
}

describe.skipIf(!process.env.TEST_DB_HOST)('approvals of code execution', () => {
  beforeAll(setupTestDb);
  beforeEach(truncateAllTables);

  it('runs code after the runtime was approved for the user who asked', async () => {
    const { run, decide } = await start();
    const asked = await run('console.log("one")');
    expect(asked).toMatchObject({ status: 'pending_approval' });
    // Asking again does not make a second request
    expect((await run('console.log("one")')).approvalId).toBe(asked.approvalId);

    expect(await decide(asked.approvalId)).toBe(200);
    // It is not an approval for somebody else
    expect((await run('console.log("one")', 'bob')).approvalId).toBeTruthy();
    expect((await run('console.log("one")')).stdout).toBe('one\n');

    // The runtime has been used now: by alice, not by bob
    expect((await run('console.log("two")')).stdout).toBe('two\n');
    expect((await run('console.log("two")', 'bob')).approvalId).toBeTruthy();
  });

  it('asks for every run with the policy "always"', async () => {
    const { run, decide } = await start('always');
    const { approvalId } = await run('console.log("one")');
    await decide(approvalId);

    expect((await run('console.log("other")')).approvalId).toBeTruthy();
    expect((await run('console.log("one")')).stdout).toBe('one\n');
    expect((await run('console.log("one")')).approvalId).toBeTruthy();
  });

  it('runs nothing after a rejection or with an old approval', async () => {
    const { run, decide } = await start('always');
    const rejected = await run('console.log("one")');
    expect(await decide(rejected.approvalId, 'DELETE')).toBe(204);
    const second = await run('console.log("one")');
    expect(second.approvalId).not.toBe(rejected.approvalId);

    const age = () =>
      getPool().query(
        "UPDATE execution.approvals SET requested_at = requested_at - interval '25 hours'"
      );
    await decide(second.approvalId);
    await age();
    const third = await run('console.log("one")');
    expect(third.approvalId).toBeTruthy();
    await age();
    expect(await decide(third.approvalId)).toBe(404);
  });

  it('keeps what was run and ends sessions that are not used', async () => {
    const { run } = await start('none');
    expect((await run('console.log("one")')).stdout).toBe('one\n');
    const { rows } = await getPool().query('SELECT code, stdout FROM execution.history');
    expect(rows).toEqual([{ code: 'console.log("one")', stdout: 'one\n' }]);

    await getPool().query("UPDATE execution.sessions SET last_activity = now() - interval '1 day'");
    await start('none');
    const sessions = await getPool().query('SELECT status FROM execution.sessions');
    expect(sessions.rows).toEqual([{ status: 'expired' }]);
  });
});
