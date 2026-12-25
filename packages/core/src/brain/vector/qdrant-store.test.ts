import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { QdrantVectorStore } from './qdrant-store.js';
import { startQdrant } from './test-services.js';

describe('QdrantVectorStore', () => {
  let qdrant: Awaited<ReturnType<typeof startQdrant>>;
  let store: QdrantVectorStore;
  const open = (dimensions = 3) =>
    new QdrantVectorStore({ url: qdrant.url, collection: 'c', dimensions });

  beforeEach(async () => {
    qdrant = await startQdrant();
    store = open();
  });
  afterEach(async () => {
    await store.close();
    await qdrant.close();
  });

  it('stores entries under our ids, which Qdrant itself does not take', async () => {
    await store.insert('memory:0198b2a0', [1, 0, 0], { type: 'memory', personalityId: null });
    await store.insertBatch([
      { id: 'knowledge:k1', vector: [1, 1, 0], metadata: { type: 'knowledge' } },
      { id: 'knowledge:k2', vector: [0, 0, 1] },
    ]);

    expect(await store.search([1, 0, 0], 10, 0.5)).toEqual([
      {
        id: 'memory:0198b2a0',
        score: expect.closeTo(1, 5),
        metadata: { type: 'memory', personalityId: null },
      },
      {
        id: 'knowledge:k1',
        score: expect.closeTo(Math.SQRT1_2, 5),
        metadata: { type: 'knowledge' },
      },
    ]);
    expect(await store.search([1, 0, 0], 1)).toHaveLength(1);
  });

  it('replaces, deletes and counts', async () => {
    await store.insert('memory:a', [1, 0, 0]);
    await store.insert('memory:a', [0, 1, 0]);
    await store.insert('knowledge:a', [0, 0, 1]);
    expect(await store.count()).toBe(2);
    expect(await store.search([1, 0, 0], 5, 0.5)).toEqual([]);

    expect(await store.delete('memory:a')).toBe(true);
    expect(await store.count()).toBe(1);
    expect((await open().search([0, 0, 1], 5, 0.5)).map((r) => r.id)).toEqual(['knowledge:a']);
  });

  it('goes on when the collection was lost', async () => {
    await store.insert('a', [1, 0, 0]);
    qdrant.collections.clear();
    await store.insert('b', [1, 0, 0]);
    expect(await store.count()).toBe(1);
  });

  it('leaves a collection of another width alone, and says what to do', async () => {
    await store.insert('a', [1, 0, 0]);
    const wider = open(4);
    await expect(wider.count()).rejects.toThrow('holds vectors of 3 dimensions');
    await expect(wider.count()).rejects.toThrow('brain.vector.qdrant.collection');
    expect(await store.count()).toBe(1);
  });

  it('throws when Qdrant does not answer, and does not say that it deleted', async () => {
    await store.insert('a', [1, 0, 0]);
    qdrant.down = true;
    expect(await store.healthCheck()).toBe(false);
    await expect(store.delete('a')).rejects.toThrow();
    await expect(store.count()).rejects.toThrow();
    await expect(store.search([1, 0, 0], 1)).rejects.toThrow();
    qdrant.down = false;
    expect(await store.healthCheck()).toBe(true);
    expect(await store.count()).toBe(1);
  });
});
