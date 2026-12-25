/**
 * Semantic search as the gateway runs it: from `BrainModule` and its configuration, through
 * the HTTP routes, on a database, with an embedding service and a Qdrant on localhost.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigSchema } from '@secureyeoman/shared';
import { createNoopLogger, type SecureLogger } from '../../logging/logger.js';
import { BrainModule } from '../../modules/brain-module.js';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../../test-setup.js';
import { registerBrainRoutes } from '../brain-routes.js';
import type { BrainManager } from '../manager.js';
import {
  startAgnosRuntime,
  startChroma,
  startEmbeddingService,
  startQdrant,
  type TestService,
} from './test-services.js';
import { VectorIndexKeeper } from './index-keeper.js';
import { VectorMemoryManager } from './manager.js';

interface Gateway {
  module: BrainModule;
  brain: BrainManager;
  app: FastifyInstance;
  warnings: string[];
  stop(): Promise<void>;
}

/** Longer than usual, as a busy machine takes its time. */
const waitFor = (check: () => unknown) => vi.waitFor(check, 20_000);

describe('semantic search of the gateway', () => {
  let embedding: TestService;
  let qdrant: Awaited<ReturnType<typeof startQdrant>>;
  let vector: Record<string, unknown>;
  const running: Gateway[] = [];

  beforeAll(setupTestDb);
  afterAll(teardownTestDb);
  beforeEach(async () => {
    await truncateAllTables();
    embedding = await startEmbeddingService();
    qdrant = await startQdrant();
    vector = {
      enabled: true,
      provider: 'api',
      api: { provider: 'ollama', baseUrl: embedding.url },
      backend: 'qdrant',
      qdrant: { url: qdrant.url },
    };
  });
  afterEach(async () => {
    for (const gateway of running.splice(0)) await gateway.stop();
    await embedding.close();
    await qdrant.close();
  });

  async function start(over: Record<string, unknown> = {}): Promise<Gateway> {
    const warnings: string[] = [];
    const logger: SecureLogger = {
      ...createNoopLogger(),
      warn: (fields: unknown, message?: string) =>
        void warnings.push(`${message}: ${JSON.stringify(fields)}`),
      child: () => logger,
    } as SecureLogger;
    const module = new BrainModule({ getAlertManager: () => null });
    const config = ConfigSchema.parse({ brain: { vector: { ...vector, ...over } } });
    await module.init({ config, logger });
    const brain = module.getBrainManager()!;
    const app = Fastify();
    registerBrainRoutes(app, { brainManager: brain });
    module.startLateWorkers();
    const gateway: Gateway = {
      module,
      brain,
      app,
      warnings,
      stop: async () => {
        await app.close();
        await module.cleanup();
      },
    };
    running.push(gateway);
    return gateway;
  }

  async function stop(gateway: Gateway): Promise<void> {
    running.splice(running.indexOf(gateway), 1);
    await gateway.stop();
  }

  /** As `start`, but its keeper looks again after `retryMs`, not after a minute. */
  async function startWithKeeper(retryMs: number) {
    const gateway = await start({ enabled: false });
    const { module, brain } = gateway;
    (brain as unknown as { config: { vector: { enabled: boolean } } }).config.vector.enabled = true;
    const keeper = new VectorIndexKeeper({
      config: ConfigSchema.parse({ brain: { vector } }).brain.vector,
      storage: module.getBrainStorage()!,
      brainManager: brain,
      logger: createNoopLogger(),
      retryMs,
    });
    const { stop } = gateway;
    gateway.stop = async () => {
      await keeper.stop();
      await stop();
    };
    keeper.start();
    return { ...gateway, keeper };
  }

  async function similar({ app }: Gateway, query: string, more = '') {
    const url = `/api/v1/brain/search/similar?query=${encodeURIComponent(query)}${more}`;
    const res = await app.inject({ method: 'GET', url });
    return { status: res.statusCode, ...res.json() };
  }

  const found = async (gateway: Gateway, query: string, more = '') =>
    ((await similar(gateway, query, more)).results as { content: string }[]).map((r) => r.content);

  /** Until the entries that were there are indexed, too. */
  const ready = (gateway: Gateway, entries: number) =>
    waitFor(() => {
      expect(gateway.brain.vectorProblem).toBeNull();
      expect(points()).toBe(entries);
    });
  const points = () => qdrant.collections.get('secureyeoman_memories')?.points.size;

  it('stays off by default, and asks no service', async () => {
    const gateway = await start({ enabled: undefined });
    await gateway.brain.remember('semantic', 'My car is red', 'test');
    expect(await similar(gateway, 'automobile')).toMatchObject({
      status: 501,
      message: 'Semantic search is not switched on for this server',
    });
    expect(gateway.brain.vectorProblem).toBeNull();
    expect(embedding.requests).toEqual([]);
    expect(qdrant.requests).toEqual([]);
  });

  it('finds by meaning what is stored, edited and deleted', async () => {
    const gateway = await start();
    const { brain } = gateway;
    await ready(gateway, 0).catch(() => {}); // the collection comes with the first look
    const memory = await brain.remember('semantic', 'My car is red', 'test');
    await brain.remember('semantic', 'We had soup', 'test');
    const knowledge = await brain.learn('garage', 'Room for one vehicle', 'test');

    expect(await similar(gateway, 'automobile')).toMatchObject({
      status: 200,
      results: expect.arrayContaining([
        expect.objectContaining({ id: memory.id, content: 'My car is red' }),
        expect.objectContaining({ id: knowledge.id, content: 'Room for one vehicle' }),
      ]),
    });
    expect(await found(gateway, 'automobile', '&type=memories')).toEqual(['My car is red']);
    // Neither shares a word with what is asked for
    const recalled = await brain.recall({ search: 'automobile' });
    expect(recalled.map((m) => m.content)).toEqual(['My car is red']);
    expect(await brain.getRelevantContext('automobile')).toContain('My car is red');

    await brain.updateKnowledge(knowledge.id, { content: 'Room for a big meal' });
    expect(await found(gateway, 'automobile', '&type=knowledge')).toEqual([]);
    expect(await found(gateway, 'dinner', '&type=knowledge')).toEqual(['Room for a big meal']);

    await brain.forget(memory.id);
    await brain.deleteKnowledge(knowledge.id);
    expect(await found(gateway, 'automobile')).toEqual([]);
    expect(points()).toBe(1);
  }, 30_000);

  it('finds the memories of a personality and the shared ones, not those of others', async () => {
    const gateway = await start();
    const { brain } = gateway;
    await waitFor(() => expect(brain.vectorEnabled).toBe(true));
    // More of the others than a search looks at first
    for (let i = 0; i < 30; i++) {
      await brain.remember('semantic', `Their car ${i}`, 'test', {}, 0.5, 'p2');
    }
    await brain.remember('semantic', 'My car', 'test', {}, 0.5, 'p1');
    await brain.remember('semantic', 'Our car', 'test');
    const mine = await found(gateway, 'automobile', '&personalityId=p1&limit=5');
    expect(mine.sort()).toEqual(['My car', 'Our car']);
  }, 30_000);

  it('indexes what was stored before it was switched on, and after a restart only the rest', async () => {
    const before = await start({ enabled: false });
    for (let i = 0; i < 70; i++) await before.brain.remember('semantic', `Car ${i}`, 'test');
    await before.brain.learn('kitchen', 'How to cook', 'test');
    await stop(before);

    const first = await start();
    await ready(first, 71);
    expect(await found(first, 'dinner')).toEqual(['How to cook']);
    await stop(first);

    const off = await start({ enabled: false });
    const [gone] = await off.brain.recall({ limit: 1 });
    await off.brain.forget(gone!.id);
    await off.brain.remember('semantic', 'The gateway is new', 'test');
    await stop(off);

    embedding.requests.length = 0;
    const second = await start();
    await waitFor(async () => {
      expect(await found(second, 'computer')).toEqual(['The gateway is new']);
    });
    expect(points()).toBe(71);
    const asked = embedding.requests.flatMap((r) => r.body.input as string[]);
    expect(asked.filter((text) => text.startsWith('Car '))).toEqual([]);
  }, 60_000);

  it('writes everything again on a reindex, and when the store lost it or the model changes', async () => {
    const gateway = await start();
    await waitFor(() => expect(gateway.brain.vectorEnabled).toBe(true));
    await gateway.brain.remember('semantic', 'My car', 'test');
    await gateway.brain.learn('kitchen', 'How to cook', 'test');

    qdrant.collections.clear();
    const res = await gateway.app.inject({ method: 'POST', url: '/api/v1/brain/reindex' });
    expect(res.json()).toMatchObject({ indexed: 2, memoriesCount: 1, knowledgeCount: 1 });
    expect(points()).toBe(2);
    await stop(gateway);

    qdrant.collections.clear();
    const next = await start();
    await ready(next, 2);
    expect(next.warnings.join()).toContain('The vector index lost entries');
    await stop(next);

    embedding.requests.length = 0;
    const model = { provider: 'ollama', model: 'another', baseUrl: embedding.url };
    await start({ api: model });
    await waitFor(() => {
      const asked = embedding.requests.flatMap((r) => r.body.input as string[]);
      expect(asked).toEqual(expect.arrayContaining(['My car', 'kitchen: How to cook']));
    });
  }, 60_000);

  it('starts without its services, says so, and works once they are there', async () => {
    const port = Number(new URL(qdrant.url).port);
    await qdrant.close();
    const gateway = await start();
    await gateway.brain.remember('semantic', 'My car is red', 'test');
    await waitFor(() => expect(gateway.warnings).toHaveLength(1));
    expect(gateway.warnings[0]).toMatch(/^Semantic search is not available.*vector store qdrant/);

    expect(await similar(gateway, 'automobile')).toMatchObject({
      status: 503,
      message: expect.stringContaining('The vector store qdrant does not work'),
    });
    const res = await gateway.app.inject({ method: 'POST', url: '/api/v1/brain/reindex' });
    expect(res.statusCode).toBe(503);
    // By its words it is found all the same
    expect(await gateway.brain.recall({ search: 'red car' })).toHaveLength(1);

    qdrant = await startQdrant(port);
    await stop(gateway);
    const next = await start();
    await ready(next, 1);
    expect(await found(next, 'automobile')).toEqual(['My car is red']);
  }, 60_000);

  it('goes off with the embedding service, and comes back with it', async () => {
    const gateway = await startWithKeeper(100);
    const { brain, app } = gateway;
    expect(brain.vectorProblem).toBe('it is still starting');
    await waitFor(() => expect(brain.vectorEnabled).toBe(true));

    embedding.down = true;
    const reindex = await app.inject({ method: 'POST', url: '/api/v1/brain/reindex' });
    expect(reindex.json()).toMatchObject({ memoriesCount: 0 }); // nothing to ask for
    const memory = await brain.remember('semantic', 'My car is red', 'test');
    await waitFor(() =>
      expect(brain.vectorProblem).toContain('The embedding provider ollama-embed')
    );
    // Nobody waits for the service while it is away
    const asked = embedding.requests.length;
    expect(await brain.recall({ search: 'red car' })).toHaveLength(1);
    expect(embedding.requests.length - asked).toBeLessThanOrEqual(1);

    embedding.down = false;
    await waitFor(async () => {
      expect((await similar(gateway, 'automobile')).results).toEqual([
        expect.objectContaining({ id: memory.id }),
      ]);
    });

    embedding.down = true;
    const res = await app.inject({ method: 'POST', url: '/api/v1/brain/reindex' });
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toMatch(/^Semantic search is not available: .*out of order/);
  }, 60_000);

  it('does not give up entries because the store cannot write for a while', async () => {
    const gateway = await startWithKeeper(100);
    const { brain } = gateway;
    await waitFor(() => expect(brain.vectorEnabled).toBe(true));
    qdrant.state.readOnly = true;
    await brain.remember('semantic', 'My car is red', 'test');
    await waitFor(() => expect(brain.vectorProblem).toContain('Internal Server Error'));
    // Let it look a few times
    const looks = qdrant.requests.length;
    await waitFor(() => expect(qdrant.requests.length).toBeGreaterThan(looks + 10));

    qdrant.state.readOnly = false;
    await waitFor(async () => {
      expect(await found(gateway, 'automobile')).toEqual(['My car is red']);
    });
    expect(points()).toBe(1);
  }, 60_000);

  it('is back soon after a question that the model refuses, also while it indexes', async () => {
    const before = await start({ enabled: false });
    for (let i = 0; i < 300; i++) await before.brain.remember('semantic', `Car ${i}`, 'test');
    await stop(before);

    embedding.delayMs = 200;
    const { brain } = await start();
    await waitFor(() => expect(points()).toBeGreaterThan(0));
    await expect(brain.semanticSearch('x'.repeat(10_001))).rejects.toThrow('too long');
    expect(brain.vectorProblem).toContain('too long');
    await waitFor(() => expect(brain.vectorEnabled).toBe(true));
    expect(points()).toBeLessThan(300);
    await waitFor(() => expect(points()).toBe(300));
  }, 60_000);

  it('asks nothing more of the store once it is stopped', async () => {
    embedding.delayMs = 300;
    await stop(await start());
    await waitFor(() => expect(embedding.requests).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(qdrant.requests).toEqual([]);
  });

  it('leaves the index of another gateway on the same database alone', async () => {
    const other = { qdrant: { url: qdrant.url, collection: 'other' } };
    const first = await start();
    await first.brain.remember('semantic', 'My car is red', 'test');
    await ready(first, 1);
    const second = await start(other);
    await waitFor(async () => {
      expect(await found(second, 'automobile')).toEqual(['My car is red']);
    });
    await Promise.all([stop(first), stop(second)]);

    embedding.requests.length = 0;
    for (const over of [{}, other]) {
      const again = await start(over);
      await waitFor(async () => {
        expect(await found(again, 'automobile')).toEqual(['My car is red']);
      });
      await stop(again);
    }
    const asked = embedding.requests.flatMap((r) => r.body.input as string[]);
    expect(asked).not.toContain('My car is red');
  }, 60_000);

  it('does not take what another gateway writes or deletes meanwhile for a loss', async () => {
    const { module, brain } = await start({ enabled: false });
    const storage = module.getBrainStorage()!;
    const held = new Set<string>();
    let meanwhile = async () => {};
    const manager = new VectorMemoryManager({
      embeddingProvider: {
        name: 'test',
        dimensions: () => 1,
        embed: async (t) => t.map(() => [1]),
      },
      vectorStore: {
        insert: async (id) => void held.add(id),
        insertBatch: async (items) => {
          for (const { id } of items) held.add(id);
        },
        search: async () => [],
        delete: async (id) => held.delete(id),
        count: async () => {
          const count = held.size;
          await meanwhile();
          return Math.min(count, held.size);
        },
        close: async () => {},
      },
      ledger: { storage, store: 'shared', model: 'test' },
    });
    const old = await brain.remember('semantic', 'My car is red', 'test');
    await manager.indexMemory(old);

    const added = await brain.remember('semantic', 'My car is blue', 'test');
    meanwhile = async () => {
      held.add(`memory:${added.id}`);
      await storage.markIndexed('shared', [{ id: `memory:${added.id}`, fingerprint: 'x' }]);
    };
    expect(await manager.hasLostEntries()).toBe(false);
    meanwhile = async () => {
      await brain.forget(old.id);
      held.delete(`memory:${old.id}`);
    };
    expect(await manager.hasLostEntries()).toBe(false);
    meanwhile = async () => {};
    expect(await manager.hasLostEntries()).toBe(false);
    held.clear();
    expect(await manager.hasLostEntries()).toBe(true);
  });

  it('leaves out a text that the model refuses, and indexes the others', async () => {
    const before = await start({ enabled: false });
    for (let i = 0; i < 5; i++) await before.brain.remember('semantic', `Car ${i}`, 'test');
    await before.module
      .getBrainStorage()!
      .createMemory({ type: 'semantic', content: 'x'.repeat(10_001), source: 'test' });
    await stop(before);

    const gateway = await start();
    await ready(gateway, 5);
    await waitFor(() => expect(gateway.warnings).toHaveLength(1));
    expect(gateway.warnings[0]).toMatch(/cannot be indexed.*"count":1.*too long/);
    const res = await gateway.app.inject({ method: 'POST', url: '/api/v1/brain/reindex' });
    expect(res.json()).toMatchObject({ indexed: 5 });
  }, 30_000);

  it('works with every other back end that has a service or files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sy-vector-'));
    const chroma = await startChroma();
    const agnos = await startAgnosRuntime();
    try {
      const first = await start({ enabled: false });
      await first.brain.remember('semantic', 'My car is red', 'test');
      await stop(first);
      for (const over of [
        { backend: 'faiss', faiss: { persistDir: dir } },
        { backend: 'chroma', chroma: { url: chroma.url } },
        { backend: 'agnos', agnos: { runtimeUrl: agnos.url } },
      ]) {
        for (const time of ['first', 'second']) {
          const gateway = await start(over);
          await waitFor(async () => {
            expect(await found(gateway, 'automobile'), `${over.backend}, ${time} start`).toEqual([
              'My car is red',
            ]);
          });
          await stop(gateway);
        }
      }
    } finally {
      await chroma.close();
      await agnos.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('names the back end that no Daimon serves, and the key that is missing', async () => {
    const daimon = await start({ backend: 'daimon', daimon: { url: embedding.url } });
    await waitFor(() => expect(daimon.brain.vectorProblem).toContain('404'));
    vi.stubEnv('OPENAI_API_KEY', '');
    const openai = await start({ api: { provider: 'openai' } });
    await waitFor(() => expect(openai.brain.vectorProblem).toContain('OPENAI_API_KEY is not set'));
    vi.unstubAllEnvs();
  }, 30_000);
});
