/**
 * Full-text and hybrid search, the vector reindex and the knowledge base
 * statistics against a real PostgreSQL. The searches used a search_vec column
 * that no migration creates on brain.memories and brain.knowledge.
 */

import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../test-setup.js';
import { createNoopLogger } from '../logging/logger.js';
import { getPool } from '../storage/pg-pool.js';
import { DocumentManager } from './document-manager.js';
import { BrainManager } from './manager.js';
import { BrainStorage } from './storage.js';
import { VectorMemoryManager } from './vector/manager.js';
import type { MemoryType } from './types.js';
import type { VectorStore } from './vector/types.js';

/** A vector with all its weight on one of the 384 axes. */
const axis = (n: number) => Array.from({ length: 384 }, (_, i) => (i === n ? 1 : 0));

/** Vector memory on an in-memory store; every text gets the same embedding. */
function makeVectorMemory() {
  const stored = new Map<string, Record<string, unknown> | undefined>();
  const batches: number[] = [];
  const store: VectorStore = {
    insert: async (id, _vector, metadata) => void stored.set(id, metadata),
    insertBatch: async (items) => {
      batches.push(items.length);
      for (const i of items) stored.set(i.id, i.metadata);
    },
    search: async () => [],
    delete: async (id) => stored.delete(id),
    count: async () => stored.size,
    close: async () => {},
  };
  const embeddingProvider = {
    name: 'fake',
    dimensions: () => 384,
    embed: async (texts: string[]) => texts.map(() => axis(0)),
  };
  return {
    stored,
    batches,
    manager: new VectorMemoryManager({ embeddingProvider, vectorStore: store }),
  };
}

function makeBrain(storage: BrainStorage, vectorMemoryManager?: VectorMemoryManager) {
  return new BrainManager(
    storage,
    {
      enabled: true,
      maxMemories: 5000,
      maxKnowledge: 5000,
      maxContentLength: 65_536,
      vector: { enabled: true, similarityThreshold: 0.5, maxResults: 10 },
    } as never,
    { logger: createNoopLogger(), vectorMemoryManager } as never
  );
}

describe('Brain search (database)', () => {
  let storage: BrainStorage;

  beforeAll(async () => {
    await setupTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
    storage = new BrainStorage();
  });

  afterAll(async () => {
    await teardownTestDb();
  });

  const remember = (content: string, personalityId?: string) =>
    storage.createMemory({ type: 'semantic', content, source: 'test' }, personalityId);

  describe('hybrid search', () => {
    it('finds memories by word stem, those of the personality and shared ones', async () => {
      const own = await remember('The deployment is running on Fridays', 'p1');
      const shared = await remember('He deployed twice');
      const other = await remember('She deploys often', 'p2');
      await remember('Nothing to see', 'p1');

      const scoped = await storage.queryMemoriesByRRF('deploy', null, 10, 1, 1, 'p1');
      expect(scoped.map((m) => m.id).sort()).toEqual([own.id, shared.id].sort());
      expect(scoped[0]!.rrfScore).toBeCloseTo(1 / 61 + 1 / 10059, 6);
      const all = await storage.queryMemoriesByRRF('deploy', null, 10);
      expect(all.map((m) => m.id)).toContain(other.id);
    });

    it('fuses the text rank of memories with the distance of their embeddings', async () => {
      const [near, both, far] = [
        await remember('unrelated words'),
        await remember('the gateway listens on a port'),
        await remember('more unrelated words'),
      ];
      await storage.updateMemoryEmbedding(near.id, axis(1));
      await storage.updateMemoryEmbedding(
        both.id,
        axis(1).map((v, i) => (i === 2 ? 0.5 : v))
      );
      await storage.updateMemoryEmbedding(far.id, axis(3));

      const found = await storage.queryMemoriesByRRF('gateway', axis(1), 10);
      expect(found.map((m) => m.id)).toEqual([both.id, near.id, far.id]);
      expect(found[0]!.rrfScore).toBeCloseTo(1 / 61 + 1 / 62, 6);
    });

    it('finds knowledge by its content and by its topic', async () => {
      const byTopic = await storage.createKnowledge({
        topic: 'Networks',
        content: 'Use port 8080.',
        source: 'user',
      });
      const byContent = await storage.createKnowledge({
        topic: 'Office',
        content: 'The network closes at night.',
        source: 'user',
      });
      await storage.createKnowledge({ topic: 'Food', content: 'Soup.', source: 'user' });

      const found = await storage.queryKnowledgeByRRF('network', null, 10);
      expect(found.map((k) => k.id).sort()).toEqual([byTopic.id, byContent.id].sort());
      const near = await storage.queryKnowledgeByRRF('soup', axis(0), 10, 1, 1, 'p1');
      expect(near.map((k) => k.topic)).toEqual(['Food']);
    });

    it('scores document chunks with numbers', async () => {
      await storage.createChunks('m1', 'memories', [
        { id: 'c1', content: 'a chunk about gateways', chunkIndex: 0 },
        { id: 'c2', content: 'another chunk', chunkIndex: 1 },
      ]);
      const [chunk, ...rest] = await storage.queryChunksByRRF('gateway', null, 5);
      expect(rest).toEqual([]);
      expect(chunk).toMatchObject({ sourceId: 'm1', content: 'a chunk about gateways' });
      expect(chunk!.rrfScore).toBeTypeOf('number');
      expect(chunk!.rrfScore).toBeCloseTo(1 / 61 + 1 / 10059, 6);
    });

    it('uses the text indexes', async () => {
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL enable_seqscan = off');
        // The statements themselves, not copies: an expression that differs
        // from the indexed one would still find the rows, by reading them all
        const plans: string[] = [];
        const explaining = new BrainStorage();
        (explaining as unknown as { queryMany: unknown }).queryMany = async (
          sql: string,
          params: unknown[]
        ) => {
          const { rows } = await client.query(`EXPLAIN ${sql}`, params);
          plans.push(rows.map((r) => r['QUERY PLAN']).join('\n'));
          return [];
        };
        await explaining.queryMemoriesByRRF('deploy', null, 10, 1, 1, 'p1');
        await explaining.queryKnowledgeByRRF('deploy', null, 10);
        expect(plans[0]).toContain('idx_memories_content_fts');
        expect(plans[1]).toContain('idx_knowledge_content_fts');
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it('is there for rows that are older than the migration, however long', async () => {
      const pool = getPool();
      await pool.query(
        'DROP INDEX brain.idx_memories_content_fts, brain.idx_knowledge_content_fts'
      );
      // More distinct words than a tsvector can hold
      const words = Array.from({ length: 200_000 }, (_, i) => `w${i.toString(36)}`).join(' ');
      await remember(`gateway ${words}`);
      await storage.createKnowledge({ topic: 'gateway', content: words, source: 'user' });

      const migration = readFileSync(
        new URL('../storage/migrations/004_sy_core.sql', import.meta.url),
        'utf8'
      );
      await pool.query(migration);

      expect(await storage.queryMemoriesByRRF('gateway', null, 10)).toHaveLength(1);
      expect(await storage.queryKnowledgeByRRF('gateway', null, 10)).toHaveLength(1);
    });
  });

  describe('recall with vector memory', () => {
    it('finds by text what the vector store does not', async () => {
      const memory = await remember('the staging gateway was deployed');
      const brain = makeBrain(storage, makeVectorMemory().manager);
      // Not a substring: the plain text search would not find it
      const found = await brain.recall({ search: 'deploying gateways', limit: 5 });
      expect(found.map((m) => m.id)).toEqual([memory.id]);
    });

    it('keeps to the filters of the query', async () => {
      const make = (type: MemoryType, source: string, importance: number, env: string) =>
        storage.createMemory({
          type,
          content: 'the gateway was deployed',
          source,
          importance,
          context: { env },
        });
      const wanted = await make('preference', 'chat', 0.9, 'live');
      await make('semantic', 'chat', 0.9, 'live');
      await make('preference', 'heartbeat', 0.9, 'live');
      await make('preference', 'chat', 0.1, 'live');
      await make('preference', 'chat', 0.9, 'test');

      const brain = makeBrain(storage, makeVectorMemory().manager);
      const found = await brain.recall({
        search: 'deploying gateways',
        type: 'preference',
        source: 'chat',
        minImportance: 0.5,
        context: { env: 'live' },
        limit: 5,
      });
      expect(found.map((m) => m.id)).toEqual([wanted.id]);
    });

    it('finds what the filters ask for behind better matches', async () => {
      const make = (type: MemoryType, content: string) =>
        storage.createMemory({ type, content, source: 'test' });
      for (let i = 0; i < 10; i++) await make('semantic', 'gateway deployed');
      const wanted = [
        await make('preference', 'gateway deployed on Friday after the long review'),
        await make('preference', 'gateway deployed on Monday after the short review'),
      ];
      const brain = makeBrain(storage, makeVectorMemory().manager);
      const found = await brain.recall({
        search: 'deploying gateways',
        type: 'preference',
        limit: 2,
      });
      expect(found.map((m) => m.id).sort()).toEqual(wanted.map((m) => m.id).sort());
    });
  });

  describe('reindex', () => {
    it('writes every memory and knowledge entry to the vector store', async () => {
      await getPool().query(
        `INSERT INTO brain.memories (id, type, content, source, importance, created_at, updated_at)
         SELECT 'm' || n, 'semantic', 'memory ' || n, 'test', 0.5, 0, 0
         FROM generate_series(1, 1201) n`
      );
      const knowledge = await storage.createKnowledge(
        { topic: 'port', content: '8080', source: 'user' },
        'p1'
      );
      const vector = makeVectorMemory();

      // The second call waits for the first and does not start another one
      const brain = makeBrain(storage, vector.manager);
      const results = await Promise.all([brain.reindex(), brain.reindex()]);
      expect(results).toEqual(Array(2).fill({ memories: 1201, knowledge: 1 }));
      expect(vector.batches.reduce((sum, n) => sum + n)).toBe(1202);
      expect(vector.stored.size).toBe(1202);
      expect(vector.stored.get(`knowledge:${knowledge.id}`)).toMatchObject({
        topic: 'port',
        personalityId: 'p1',
      });
    });

    it('refuses without a vector store', async () => {
      const brain = makeBrain(storage);
      expect(brain.vectorEnabled).toBe(false);
      await expect(brain.reindex()).rejects.toThrow('Vector memory is not enabled');
    });
  });

  describe('knowledge base', () => {
    it('stores Excalidraw scenes', async () => {
      const documents = new DocumentManager({
        brainManager: makeBrain(storage),
        storage,
        logger: createNoopLogger(),
      } as never);
      const doc = await documents.ingestExcalidraw(
        { elements: [{ type: 'text', text: 'Load balancer' }] },
        'Architecture',
        null
      );
      expect(doc).toMatchObject({ format: 'excalidraw', status: 'ready', errorMessage: null });
      const [entry] = await storage.queryKnowledge({ search: 'Load balancer' });
      expect(entry!.source).toContain(doc.id);
    });

    it('counts documents and queries', async () => {
      await storage.createDocument({
        personalityId: null,
        title: 'Manual',
        format: 'md',
        visibility: 'private',
        status: 'ready',
      });
      await storage.logKnowledgeQuery({
        personalityId: null,
        queryText: 'x',
        resultsCount: 0,
        topScore: 0.25,
      });
      for (const personalityId of [undefined, 'p1']) {
        expect(await storage.getKnowledgeHealthStats(personalityId)).toEqual({
          totalDocuments: 1,
          totalChunks: 0,
          byFormat: { md: 1 },
          recentQueryCount: 1,
          avgTopScore: 0.25,
          lowCoverageQueries: 1,
        });
      }
    });

    it('averages the grounding of the answers of a personality', async () => {
      const now = Date.now();
      await getPool().query(
        `INSERT INTO chat.conversations (id, title, personality_id, message_count, created_at, updated_at)
         VALUES ('c1', 'c', 'p1', 2, $1, $1)`,
        [now]
      );
      await getPool().query(
        `INSERT INTO chat.messages (id, conversation_id, role, content, created_at, grounding_score)
         VALUES ('a', 'c1', 'assistant', '', $1, 0.25), ('b', 'c1', 'assistant', '', $1, 0.75),
                ('c', 'c1', 'user', '', $1, NULL)`,
        [now]
      );
      expect(await storage.getAverageGroundingScore('p1')).toEqual({
        averageScore: 0.5,
        totalMessages: 2,
        lowGroundingCount: 1,
      });
    });
  });
});
