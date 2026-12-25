/**
 * CognitiveMemoryStorage against a real PostgreSQL. The mocked tests in
 * cognitive-memory-store.test.ts passed while the tables, columns and the SQL
 * function it uses did not exist.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../test-setup.js';
import { CognitiveMemoryStorage } from './cognitive-memory-store.js';
import { getPool } from '../storage/pg-pool.js';
import { createNoopLogger } from '../logging/logger.js';
import { actrActivation, ageDays } from './activation.js';
import { BrainManager } from './manager.js';
import { BrainStorage } from './storage.js';

const DAY_MS = 86_400_000;

describe('CognitiveMemoryStorage (database)', () => {
  let brain: BrainStorage;
  let store: CognitiveMemoryStorage;

  beforeAll(async () => {
    await setupTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
    brain = new BrainStorage();
    store = new CognitiveMemoryStorage();
  });

  afterAll(async () => {
    await teardownTestDb();
  });

  const makeMemory = (content = 'a memory', personalityId?: string) =>
    brain.createMemory({ type: 'semantic', content, source: 'test' }, personalityId);
  const makeDocument = () =>
    brain.createDocument({
      personalityId: null,
      title: 'Runbook',
      visibility: 'private',
      status: 'ready',
    });

  it('counts accesses of documents, skills and memories', async () => {
    const doc = await makeDocument();
    const memory = await makeMemory();
    const skill = await brain.createSkill({
      name: 'deploy',
      description: '',
      instructions: '',
      enabled: true,
    } as never);

    for (let i = 0; i < 2; i++) {
      await store.recordDocumentAccess(doc.id);
      await store.recordSkillAccess(skill.id);
      await brain.touchMemories([memory.id]);
    }

    for (const [table, column, id] of [
      ['documents', 'last_accessed', doc.id],
      ['skills', 'last_accessed', skill.id],
      ['memories', 'last_accessed_at', memory.id],
    ]) {
      const { rows } = await getPool().query<{ access_count: number; at: number }>(
        `SELECT access_count, ${column} AS at FROM brain.${table} WHERE id = $1`,
        [id]
      );
      expect(rows[0]!.access_count, table).toBe(2);
      expect(rows[0]!.at, table).toBeGreaterThan(Date.now() - 60_000);
    }
  });

  it('counts a recall once per memory, and links the memories it found', async () => {
    const memories = [await makeMemory('gateway port'), await makeMemory('gateway host')];
    const manager = new BrainManager(
      brain,
      { enabled: true, cognitiveMemory: { enabled: true, retrievalThreshold: -10 } } as never,
      { logger: createNoopLogger(), cognitiveStorage: store } as never
    );
    expect(await manager.recall({ search: 'gateway' })).toHaveLength(2);

    // The link is written in the background
    await expect.poll(async () => (await store.getAssociations(memories[0]!.id)).length).toBe(1);
    const { rows } = await getPool().query('SELECT access_count FROM brain.memories');
    expect(rows).toEqual([{ access_count: 1 }, { access_count: 1 }]);
  });

  it('scores activation in SQL as activation.ts does', async () => {
    const memory = await makeMemory();
    const doc = await makeDocument();
    const at = Date.now() - 10 * DAY_MS;
    await getPool().query(
      'UPDATE brain.memories SET access_count = 4, last_accessed_at = $1 WHERE id = $2',
      [at, memory.id]
    );

    expect(await store.getMemoryActivation(memory.id)).toBeCloseTo(
      actrActivation(4, ageDays(at, Date.now())),
      4
    );
    // Never read: the score of a new item, not null
    expect(await store.getDocumentActivation(doc.id)).toBeCloseTo(
      actrActivation(0, ageDays(null, Date.now())),
      4
    );
    expect(await store.getMemoryActivation('no-such-memory')).toBeNull();
  });

  it('strengthens one association from both directions, up to 1', async () => {
    await store.recordCoActivation('b', 'a', 0.4);
    await store.recordCoActivation('a', 'b', 0.4);

    const [association, ...rest] = await store.getAssociations('b');
    expect(rest).toEqual([]);
    expect(association).toMatchObject({ sourceId: 'a', targetId: 'b', coActivationCount: 2 });
    expect(association!.weight).toBeCloseTo(0.8, 5);
    expect(association!.updatedAt).toBeGreaterThan(Date.now() - 60_000);

    await store.recordCoActivation('a', 'b', 0.4);
    expect((await store.getAssociations('a'))[0]!.weight).toBe(1);
    expect(await store.getAssociations('a', { minWeight: 1.1 })).toEqual([]);
  });

  it('sums the weights of the items associated with several others', async () => {
    await store.recordCoActivation('a', 'x', 0.3);
    await store.recordCoActivation('b', 'x', 0.4);
    await store.recordCoActivation('b', 'y', 0.2);

    const top = await store.getTopAssociatedIds(['a', 'b'], 10);
    expect([...top.keys()]).toEqual(['x', 'y']);
    expect(top.get('x')).toBeCloseTo(0.7, 5);
    expect(top.get('y')).toBeCloseTo(0.2, 5);
  });

  it('decays associations and deletes the ones that are used up', async () => {
    await store.recordCoActivation('a', 'b', 0.5);
    await store.recordCoActivation('a', 'c', 0.001);

    expect(await store.decayAssociations(0.5)).toBe(1);
    const left = await store.getAssociations('a');
    expect(left).toHaveLength(1);
    expect(left[0]!.weight).toBeCloseTo(0.25, 5);
  });

  it('stores the confidence of a document, which starts at 1', async () => {
    const doc = await makeDocument();
    const confidence = async () => {
      const { rows } = await getPool().query<{ confidence: number }>(
        'SELECT confidence FROM brain.documents WHERE id = $1',
        [doc.id]
      );
      return rows[0]!.confidence;
    };
    expect(await confidence()).toBe(1);
    await store.updateDocumentConfidence(doc.id, 0.25);
    expect(await confidence()).toBe(0.25);
  });

  it('answers the statistics page, with and without a personality', async () => {
    const often = await makeMemory('often used');
    const never = await makeMemory('never used');
    const doc = await makeDocument();
    for (let i = 0; i < 3; i++) await brain.touchMemories([often.id]);
    await store.recordCoActivation(often.id, never.id, 0.5);

    for (const personalityId of [undefined, 'some-personality']) {
      const stats = await store.getCognitiveStats(personalityId);
      expect(stats.topMemories.map((m) => m.id)).toEqual([often.id, never.id]);
      expect(stats.topMemories[0]!.activation).toBeTypeOf('number');
      expect(stats.topDocuments.map((d) => d.id)).toEqual([doc.id]);
      expect(stats.associationCount).toBe(1);
      expect(stats.avgAssociationWeight).toBeCloseTo(0.5, 5);
      expect(stats.accessTrend).toEqual([
        { day: expect.stringMatching(/^\d{4}-\d\d-\d\d$/), count: 1 },
      ]);
    }
  });

  it('keeps the statistics of one personality apart from those of another', async () => {
    const [own, ownToo, shared, other, otherToo] = [
      await makeMemory('a', 'p1'),
      await makeMemory('b', 'p1'),
      await makeMemory('c'),
      await makeMemory('d', 'p2'),
      await makeMemory('e', 'p2'),
    ];
    await brain.touchMemories([own.id, shared.id, other.id]);
    await store.recordCoActivation(own.id, ownToo.id, 0.2);
    await store.recordCoActivation(own.id, shared.id, 0.4);
    await store.recordCoActivation(other.id, otherToo.id, 0.9);

    const stats = await store.getCognitiveStats('p1');
    expect(stats.topMemories.map((m) => m.id).sort()).toEqual(
      [own.id, ownToo.id, shared.id].sort()
    );
    expect(stats.accessTrend.map((d) => d.count)).toEqual([2]);
    expect(stats.associationCount).toBe(2);
    expect(stats.avgAssociationWeight).toBeCloseTo(0.3, 5);
    expect((await store.getCognitiveStats()).associationCount).toBe(3);
  });
});
