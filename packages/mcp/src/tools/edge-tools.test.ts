import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpServiceConfig } from '@secureyeoman/shared';
import { connect, fakeCore, passThrough } from '../test-support/fake-core.js';
import { registerEdgeTools } from './edge-tools.js';

async function edgeTools(routes: Parameters<typeof fakeCore>[0], exposeEdgeTools = true) {
  const { client, requests } = fakeCore(routes);
  const mcp = await connect((server) => {
    registerEdgeTools(server, client, { exposeEdgeTools } as McpServiceConfig, passThrough());
  });
  return { ...mcp, requests };
}

describe('edge tools', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('ask the core that this service is configured with', async () => {
    const { call, requests } = await edgeTools({
      'GET /api/v1/edge/nodes': { nodes: [{ id: 'n1' }] },
      'GET /api/v1/edge/nodes/n1': { id: 'n1', status: 'online' },
      'POST /api/v1/edge/nodes/n1/decommission': () => new Response(null, { status: 204 }),
    });
    const list = await call('edge_list', { status: 'online', tags: 'gpu,fast' });
    expect(list.json()).toEqual({ nodes: [{ id: 'n1' }] });
    expect(requests[0]!.query).toEqual({ status: 'online', tags: 'gpu,fast' });
    expect((await call('edge_health', { nodeId: 'n1' })).json().status).toBe('online');
    expect((await call('edge_decommission', { nodeId: 'n1' })).isError).toBe(false);
  });

  it('edge_deploy picks a node by its requirements and sends the workload to it', async () => {
    const { call, requests } = await edgeTools({
      'POST /api/v1/edge/route': { node: { id: 'n2' } },
      'POST /api/v1/edge/deployments': { id: 'd1' },
    });
    const result = await call('edge_deploy', {
      taskType: 'inference',
      config: { model: 'm' },
      requirements: { needsGpu: true },
    });
    expect(result.json()).toEqual({ id: 'd1' });
    expect(requests[0]!.body).toEqual({ needsGpu: true });
    expect(requests[1]!.body).toMatchObject({
      nodeId: 'n2',
      taskType: 'inference',
      configJson: { model: 'm' },
      name: 'inference',
      config: { model: 'm' },
    });
  });

  it('say why when core refuses or does not offer the function', async () => {
    const { call } = await edgeTools({
      'GET /api/v1/edge/nodes': () =>
        Response.json({ error: 'Insufficient permissions' }, { status: 403 }),
    });
    const list = await call('edge_list');
    expect(list.isError).toBe(true);
    expect(list.text).toContain('Insufficient permissions');
    const update = await call('edge_update', { nodeId: 'n1', toVersion: '2' });
    expect(update.isError).toBe(true);
    expect(update.text).toContain('This core does not offer this function');
  });

  it('are off without MCP_EXPOSE_EDGE_TOOLS', async () => {
    const { client, call, requests } = await edgeTools({}, false);
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(['edge_list']);
    expect((await call('edge_list')).isError).toBe(true);
    expect(requests).toEqual([]);
  });
});
