/** Needs PostgreSQL, see vitest.db.config.ts. */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SecureLogger } from '../logging/logger.js';
import { getPool } from '../storage/pg-pool.js';
import { setupTestDb } from '../test-setup.js';
import { EdgeStore } from './edge-store.js';

describe.skipIf(!process.env.TEST_DB_HOST)('EdgeStore with a database', () => {
  const nodeId = crypto.randomUUID();
  const node = {
    nodeId,
    hostname: 'pi',
    arch: 'arm64',
    platform: 'linux',
    totalMemoryMb: 4096,
    cpuCores: 4,
    hasGpu: false,
    tags: [nodeId],
  };
  let store: EdgeStore;
  beforeAll(async () => {
    await setupTestDb();
    store = new EdgeStore(getPool(), {} as SecureLogger);
  });
  afterAll(async () => {
    await getPool().query('DELETE FROM edge.nodes WHERE node_id = $1', [nodeId]);
  });

  it('registers a node, and the same node again', async () => {
    const first = await store.upsertNode({ ...node, currentVersion: '1.0.0', latencyMs: 5 });
    expect(first).toMatchObject({ nodeId, status: 'registered', currentVersion: '1.0.0' });

    const again = await store.upsertNode({ ...node, hostname: 'pi-2' });
    expect(again).toMatchObject({
      id: first.id,
      status: 'online',
      hostname: 'pi-2',
      currentVersion: '1.0.0',
      latencyMs: 5,
    });
    expect(await store.listNodes({ tags: [nodeId] })).toMatchObject({
      nodes: [{ id: first.id }],
      total: 1,
    });
    expect((await store.findBestNodeForTask({ tags: [nodeId] }))?.id).toBe(first.id);
  });

  it('registers a node that sy-core knows already', async () => {
    await store.deleteNode((await store.getNodeByNodeId(nodeId))!.id);
    // sy-core leaves the id to the table.
    const { rows } = await getPool().query(
      `INSERT INTO edge.nodes (node_id, hostname) VALUES ($1, 'pi') RETURNING id`,
      [nodeId]
    );
    expect(await store.upsertNode({ ...node, hostname: 'pi-3' })).toMatchObject({
      id: rows[0].id,
      hostname: 'pi-3',
    });
  });

  it('takes the fractions that a node measures', async () => {
    const measured = { latencyMs: 12.4, bandwidthMbps: 93.7 };
    const stored = { latencyMs: 12, bandwidthMbps: 94 };
    const { id } = await store.upsertNode({ ...node, ...measured });
    expect(await store.getNode(id)).toMatchObject(stored);
    expect(await store.updateNodeHeartbeat(id, measured)).toMatchObject(stored);

    const find = (maxLatencyMs: number) =>
      store.findBestNodeForTask({ tags: [nodeId], maxLatencyMs });
    expect((await find(12.5))?.id).toBe(id);
    expect(await find(11.9)).toBeNull();

    const { totalMemoryMb: memory, cpuCores: cores } = node;
    const fits = async (minMemoryMb: number, minCores: number) =>
      (await store.findBestNodeForTask({ tags: [nodeId], minMemoryMb, minCores }))?.id === id;
    expect(await fits(memory - 0.5, cores - 0.5)).toBe(true);
    expect(await fits(memory + 0.5, cores)).toBe(false);
    expect(await fits(memory, cores + 0.5)).toBe(false);
  });

  it('does not take a node that measured nothing for the fastest', async () => {
    const { id } = await store.upsertNode(node);
    const nothing = { latencyMs: null, bandwidthMbps: null } as object;
    expect(await store.updateNodeHeartbeat(id, nothing)).toMatchObject(nothing);
    expect(await store.upsertNode({ ...node, ...nothing })).toMatchObject(nothing);
  });

  it('counts the nodes of all pages', async () => {
    const second = `${nodeId}-2`;
    await store.upsertNode(node);
    const { id } = await store.upsertNode({ ...node, nodeId: second });
    const page = await store.listNodes({ tags: [nodeId], limit: 1 });
    expect(page).toMatchObject({ nodes: [{ id }], total: 2 });
    await store.deleteNode(id);
  });

  it('gives no work to a decommissioned node that still runs', async () => {
    const { id } = await store.upsertNode(node);
    await store.decommissionNode(id);
    expect((await store.updateNodeHeartbeat(id))?.status).toBe('decommissioned');
    expect((await store.upsertNode(node)).status).toBe('decommissioned');
    expect(await store.findBestNodeForTask({ tags: [nodeId] })).toBeNull();

    await store.updateNodeStatus(id, 'online');
    expect((await store.findBestNodeForTask({ tags: [nodeId] }))?.id).toBe(id);
  });
});
