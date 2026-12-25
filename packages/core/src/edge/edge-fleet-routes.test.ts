import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerEdgeFleetRoutes } from './edge-fleet-routes.js';
import type { EdgeStore } from './edge-store.js';

const NODE = { id: 'n1', nodeId: 'n1', status: 'online' };

function send(method: 'POST' | 'PATCH' | 'PUT', path: string, payload?: object) {
  const edgeStore = {
    getNode: vi.fn(async (id: string) => (id === 'n1' ? NODE : null)),
    upsertNode: vi.fn(async () => NODE),
    updateNodeStatus: vi.fn(async () => NODE),
    updateDeploymentStatus: vi.fn(async () => ({ id: 'd1' })),
    findBestNodeForTask: vi.fn(async () => NODE),
    updateNodeHeartbeat: vi.fn(async () => NODE),
    updateWireguard: vi.fn(async () => NODE),
    createDeployment: vi.fn(async () => ({ id: 'd1' })),
    createOtaUpdate: vi.fn(async () => ({ id: 'u1' })),
  };
  const app = Fastify();
  registerEdgeFleetRoutes(app, { edgeStore: edgeStore as unknown as EdgeStore });
  return app.inject({ method, url: `/api/v1/edge${path}`, payload }).then((response) => ({
    statusCode: response.statusCode,
    message: String(response.json().message),
    edgeStore,
  }));
}

describe('edge fleet routes', () => {
  it.each(['/nodes/n1/status', '/deployments/d1/status'])('%s takes known states', async (path) => {
    expect((await send('PATCH', path, { status: 'bogus' })).statusCode).toBe(400);
    expect((await send('PATCH', path)).statusCode).toBe(400);
  });

  it('changes a state', async () => {
    const node = await send('PATCH', '/nodes/n1/status', { status: 'offline' });
    expect(node.statusCode).toBe(200);
    expect(node.edgeStore.updateNodeStatus).toHaveBeenCalledWith('n1', 'offline');

    const update = { status: 'failed', errorMessage: 'OOM' };
    const deployment = await send('PATCH', '/deployments/d1/status', update);
    expect(deployment.statusCode).toBe(200);
    expect(deployment.edgeStore.updateDeploymentStatus).toHaveBeenCalledWith('d1', update);
  });

  it('registers a node that says who it is', async () => {
    const node = { nodeId: 'n1', hostname: 'pi', tags: ['lab'], latencyMs: 1.5 };
    const { statusCode, edgeStore } = await send('POST', '/nodes/register', node);
    expect(statusCode).toBe(201);
    expect(edgeStore.upsertNode).toHaveBeenCalledWith(expect.objectContaining(node));
    expect((await send('POST', '/nodes/register', { hostname: 'pi' })).statusCode).toBe(400);
    expect((await send('POST', '/nodes/register')).statusCode).toBe(400);
  });

  it('finds a node for a task without requirements', async () => {
    const { statusCode, edgeStore } = await send('POST', '/route');
    expect(statusCode).toBe(200);
    expect(edgeStore.findBestNodeForTask).toHaveBeenCalledWith({});
  });

  it('takes a heartbeat with and without measurements', async () => {
    for (const beat of [undefined, { latencyMs: 1.5 }, { latencyMs: null, currentVersion: '2' }]) {
      const { statusCode, edgeStore } = await send('POST', '/nodes/n1/heartbeat', beat);
      expect(statusCode).toBe(200);
      expect(edgeStore.updateNodeHeartbeat).toHaveBeenCalledWith('n1', beat);
    }
  });

  it.each([
    ['PUT', '/nodes/n1/wireguard', { pubkey: 'k', endpoint: 'e:1', ip: '10.0.0.2' }],
    ['POST', '/deployments', { nodeId: 'n1', taskType: 'inference' }],
    ['POST', '/nodes/n1/update', { toVersion: '2.0.0' }],
  ] as const)('%s %s needs all of its fields', async (method, path, body) => {
    expect((await send(method, path, body)).statusCode).toBeLessThan(300);
    expect((await send(method, path)).statusCode).toBe(400);
    for (const field of Object.keys(body)) {
      const { statusCode, message } = await send(method, path, { ...body, [field]: undefined });
      expect(statusCode).toBe(400);
      expect(message).toContain(field);
    }
  });

  it.each([
    ['/nodes/n1/heartbeat', { latencyMs: 'fast' }],
    ['/nodes/register', { nodeId: 'n1', hostname: 'pi', cpuCores: 1.5 }],
    ['/nodes/register', { nodeId: 'n1', hostname: 'pi', latencyMs: 1e12 }],
    ['/route', { minMemoryMb: 'much' }],
  ])('%s refuses what the table cannot hold', async (path, body) => {
    expect((await send('POST', path, body)).statusCode).toBe(400);
  });

  it('deploys to nodes that exist', async () => {
    const { statusCode, message } = await send('POST', '/deployments', {
      nodeId: 'gone',
      taskType: 'inference',
    });
    expect([statusCode, message]).toEqual([404, 'Edge node not found']);
  });
});
