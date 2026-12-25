/**
 * A batch of prompts from the request to its stored answers, with the gateway's own routes and
 * tables; only the model is a stand-in. Needs PostgreSQL, see vitest.db.config.ts.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { getPool } from '../storage/pg-pool.js';
import { setupTestDb, truncateAllTables } from '../test-setup.js';
import { BatchInferenceManager } from './batch-inference-manager.js';
import { registerBatchInferenceRoutes } from './batch-inference-routes.js';

describe.skipIf(!process.env.TEST_DB_HOST)('batch inference', () => {
  const chat = vi.fn();
  let app: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    await setupTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
    chat.mockReset().mockImplementation(async ({ messages }) => {
      const text = messages.at(-1).content;
      if (text === 'bad') throw new Error('the model does not answer');
      return { content: `answer to ${text}` };
    });
    const manager = new BatchInferenceManager({
      pool: getPool(),
      logger: { info: vi.fn() } as never,
      getAIClient: () => ({ chat }) as never,
    });
    app = Fastify();
    registerBatchInferenceRoutes(app, {
      secureYeoman: {
        getBatchInferenceManager: () => manager,
        getLicenseManager: () => ({ isFeatureAllowed: () => true }),
      } as never,
    });
  });

  const url = '/api/v1/ai/batch';
  const submit = (prompts: unknown, concurrency?: number) =>
    app.inject({ method: 'POST', url, payload: { name: 'try', prompts, concurrency } });
  const job = async (id: string) => (await app.inject(`${url}/${id}`)).json();

  it('answers all prompts and keeps the answers', async () => {
    const created = await submit([
      { id: 'a', prompt: 'one', systemPrompt: 'Be brief' },
      { id: 'b', prompt: 'bad' },
    ]);
    expect(created.statusCode).toBe(202);
    const { id } = created.json();
    await vi.waitFor(async () => {
      expect(await job(id)).toMatchObject({
        status: 'completed',
        completedPrompts: 1,
        failedPrompts: 1,
        results: expect.arrayContaining([
          expect.objectContaining({ promptId: 'a', response: 'answer to one' }),
          expect.objectContaining({ promptId: 'b', error: 'the model does not answer' }),
        ]),
      });
    });
    expect((await app.inject(url)).json()).toMatchObject([{ id, name: 'try' }]);
  });

  it('stays cancelled when the last answer comes in afterwards', async () => {
    let finish = () => {};
    chat.mockImplementation(
      () => new Promise((done) => (finish = () => done({ content: 'late' } as never)))
    );
    const { id } = (await submit([{ id: 'a', prompt: 'one' }])).json();
    await vi.waitFor(() => expect(chat).toHaveBeenCalled());
    expect((await app.inject({ method: 'DELETE', url: `${url}/${id}` })).json()).toEqual({
      ok: true,
    });
    finish();
    await vi.waitFor(async () => expect((await job(id)).completedPrompts).toBe(1));
    await new Promise((done) => setTimeout(done, 100));
    expect((await job(id)).status).toBe('cancelled');
  });

  it('knows no job under an id that is none', async () => {
    expect((await app.inject(`${url}/none`)).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `${url}/none` })).statusCode).toBe(404);
  });

  it('refuses prompts without a text', async () => {
    expect((await submit(['Hello'])).statusCode).toBe(400);
    expect((await submit([])).statusCode).toBe(400);
  });
});
