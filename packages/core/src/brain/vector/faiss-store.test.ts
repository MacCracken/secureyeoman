import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FaissVectorStore } from './faiss-store.js';

/** With the real faiss-node: a mock had answered for functions that it does not have. */
const available = await import('faiss-node').then(
  () => true,
  () => false
);

describe.runIf(available)('FaissVectorStore', () => {
  let dir: string;
  const open = (dimensions = 3) => new FaissVectorStore(dimensions, dir);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sy-faiss-'));
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  const idsNear = async (store: FaissVectorStore, vector: number[], limit = 10, threshold = 0.5) =>
    (await store.search(vector, limit, threshold)).map(({ id }) => id);

  it('finds the nearest vectors, whatever their length, with their metadata', async () => {
    const store = open();
    expect(await store.search([1, 0, 0], 5)).toEqual([]);
    await store.insert('memory:x', [5, 0, 0], { personalityId: 'p1' });
    await store.insertBatch([
      { id: 'memory:xy', vector: [3, 3, 0] },
      { id: 'memory:z', vector: [0, 0, 1] },
    ]);

    const found = await store.search([2, 0, 0], 10, 0.5);
    expect(found).toEqual([
      { id: 'memory:x', score: expect.closeTo(1, 5), metadata: { personalityId: 'p1' } },
      { id: 'memory:xy', score: expect.closeTo(Math.SQRT1_2, 5), metadata: undefined },
    ]);
    expect(await idsNear(store, [2, 0, 0], 1)).toEqual(['memory:x']);
    expect(await store.count()).toBe(3);
  });

  it('replaces an entry that it has, and finds the others after a deletion', async () => {
    const store = open();
    await store.insert('a', [1, 0, 0]);
    await store.insert('b', [0, 1, 0]);
    await store.insert('c', [0, 0, 1]);
    await store.insert('a', [0, 1, 0.1]);
    expect(await idsNear(store, [1, 0, 0])).toEqual([]);
    expect(await idsNear(store, [0, 1, 0])).toEqual(['b', 'a']);

    expect(await store.delete('b')).toBe(true);
    expect(await store.delete('b')).toBe(false);
    expect(await idsNear(store, [0, 1, 0])).toEqual(['a']);
    expect(await idsNear(store, [0, 0, 1])).toEqual(['c']);
    expect(await store.count()).toBe(2);
  });

  it('has everything again after a restart', async () => {
    const store = open();
    await store.insert('a', [1, 0, 0], { type: 'memory' });
    await store.insert('b', [0, 1, 0]);
    await store.delete('b');
    await store.close();

    const next = open();
    expect(await next.search([1, 0, 0], 5)).toEqual([
      { id: 'a', score: expect.closeTo(1, 5), metadata: { type: 'memory' } },
    ]);
  });

  it('saves on its own, soon after a change', async () => {
    vi.useFakeTimers();
    await open().insert('a', [1, 0, 0]);
    expect(await open().count()).toBe(0);
    vi.advanceTimersByTime(500);
    expect(await open().count()).toBe(1);
  });

  it('is empty, not wrong, after a crash, a damaged file or a change of the model', async () => {
    const store = open();
    await store.insert('a', [1, 0, 0]);
    await store.close();
    expect(await open(2).count()).toBe(0);

    // The process ends before the edit is saved
    vi.useFakeTimers();
    await open().insert('a', [0, 1, 0]);
    expect(await open().count()).toBe(0);
    vi.useRealTimers();

    const again = open();
    await again.insert('a', [1, 0, 0]);
    await again.close();
    writeFileSync(join(dir, 'sidecar.json'), '{"entries":[]}');
    expect(await open().count()).toBe(0);
    writeFileSync(join(dir, 'sidecar.json'), 'nonsense');
    expect(await open().count()).toBe(0);
  });

  it('writes nothing when it was not used', async () => {
    const store = new FaissVectorStore(3, join(dir, 'unused'));
    await store.close();
    expect(existsSync(join(dir, 'unused'))).toBe(false);
  });

  it('knows the home directory by ~', () => {
    const { persistDir } = new FaissVectorStore(3, '~/x') as unknown as { persistDir: string };
    expect(persistDir).toBe(join(homedir(), 'x'));
  });
});

describe('FaissVectorStore without faiss-node', () => {
  it('says what to set instead', async () => {
    vi.resetModules();
    vi.doMock('faiss-node', () => {
      throw new Error('no such module');
    });
    const { FaissVectorStore: Store } = await import('./faiss-store.js');
    await expect(new Store(3, '/nowhere').count()).rejects.toThrow(
      'Set brain.vector.backend to qdrant or chroma'
    );
    vi.doUnmock('faiss-node');
  });
});
