import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgnosClient } from '../../integrations/agnos/agnos-client.js';
import { createNoopLogger } from '../../logging/logger.js';
import { AgnosVectorStore } from './agnos-store.js';
import { startAgnosRuntime } from './test-services.js';

describe('AgnosVectorStore', () => {
  let runtime: Awaited<ReturnType<typeof startAgnosRuntime>>;
  const open = () =>
    new AgnosVectorStore(new AgnosClient({ runtimeUrl: runtime.url }, createNoopLogger()));

  beforeEach(async () => {
    runtime = await startAgnosRuntime();
  });
  afterEach(() => runtime.close());

  it('stores entries and finds them by our ids, in a collection of its own', async () => {
    const store = open();
    expect(await store.search([1, 0, 0], 5)).toEqual([]);
    await store.insert('memory:a', [1, 0, 0], { type: 'memory', personalityId: 'p1' });
    const more = Array.from({ length: 150 }, (_, i) => ({ id: `k${i}`, vector: [0, 1, 0] }));
    await store.insertBatch(more);

    expect(await store.search([1, 0, 0], 5, 0.5)).toEqual([
      {
        id: 'memory:a',
        score: expect.closeTo(1, 5),
        metadata: { type: 'memory', personalityId: 'p1' },
      },
    ]);
    expect(await store.count()).toBe(151);
    expect([...runtime.collections.keys()]).toEqual(['secureyeoman_memories']);
  });

  it('finds an entry by its last vector only, and not at all once it is deleted', async () => {
    const store = open();
    await store.insert('a', [1, 0, 0]);
    await store.insert('a', [1, 0.1, 0]);
    await store.insert('b', [1, 0.5, 0]);
    expect((await store.search([1, 0, 0], 2)).map((r) => r.id)).toEqual(['a', 'b']);
    await store.insert('a', [0, 0, 1]);
    // The two old vectors of a are nearer than b
    expect((await store.search([1, 0, 0], 1)).map((r) => r.id)).toEqual(['b']);
    expect(await store.delete('b')).toBe(true);
    expect(await store.delete('b')).toBe(false);
    expect(await store.search([1, 0, 0], 5, 0.5)).toEqual([]);
    expect(await store.count()).toBe(1);
  });

  it('begins anew after a restart of either side, so that nothing old is found', async () => {
    const store = open();
    await store.insert('a', [1, 0, 0]);
    const next = open();
    expect(await next.count()).toBe(0);
    expect(runtime.collections.size).toBe(0);

    await next.insert('a', [1, 0, 0]);
    runtime.collections.clear();
    expect(await next.count()).toBe(0);
  });

  it('throws when the runtime does not answer', async () => {
    runtime.down = true;
    const store = open();
    await expect(store.count()).rejects.toThrow('failed: 500');
    runtime.down = false;
    expect(await store.count()).toBe(0);
  });
});
