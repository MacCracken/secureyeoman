import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { McpServiceServer } from '../server.js';
import { CoreApiClient } from '../core-client.js';
import type { McpServiceConfig } from '@secureyeoman/shared';
import { MCP_VERSION } from '../utils/version.js';

// Mock core server that simulates SecureYeoman's API
let mockCore: FastifyInstance;
let mcpServer: McpServiceServer;
let mockCoreUrl: string;

function makeConfig(overrides?: Partial<McpServiceConfig>): McpServiceConfig {
  return {
    enabled: true,
    port: 0, // OS-assigned
    host: '127.0.0.1',
    transport: 'streamable-http',
    autoRegister: false,
    coreUrl: mockCoreUrl,
    tokenSecret: 'a-test-token-secret-that-is-at-least-32-chars',
    exposeFilesystem: false,
    allowedPaths: [],
    rateLimitPerTool: 30,
    logLevel: 'info',
    ...overrides,
  };
}

beforeAll(async () => {
  // Start mock core server
  mockCore = Fastify({ logger: false });

  mockCore.get('/health', async () => ({ status: 'ok' }));

  mockCore.post('/api/v1/auth/verify', async (request) => {
    const body = request.body as { token?: string; resource?: string; action?: string };
    if (body?.token === 'valid-user-token') {
      return {
        valid: true,
        userId: 'admin',
        role: 'admin',
        permissions: ['*'],
        ...(body.resource && body.action ? { authorized: true } : {}),
      };
    }
    return { valid: false };
  });

  mockCore.get('/api/v1/brain/knowledge', async (request) => ({
    entries: [{ id: '1', content: 'Test knowledge', type: 'fact' }],
    query: request.query,
  }));

  mockCore.get('/api/v1/tasks', async () => ({
    tasks: [{ id: '1', name: 'Test task', status: 'completed' }],
  }));

  mockCore.get('/api/v1/metrics', async () => ({
    uptime: 3600,
    tasksCompleted: 42,
  }));

  mockCore.post('/api/v1/workflows/:id/run', async (request) => {
    return { actingPersonality: request.headers['x-acting-personality'] ?? null };
  });

  // p1 may use the knowledge, and the operator everything but the workflows
  mockCore.get('/api/v1/mcp/tools', async (request) => {
    const names =
      request.headers['x-acting-personality'] === 'p1'
        ? ['knowledge_search']
        : ['knowledge_search', 'task_list'];
    return {
      tools: [
        ...names.map((name) => ({ name, serverName: 'YEOMAN MCP' })),
        { name: 'workflow_run', serverName: 'Another server' },
      ],
    };
  });

  mockCore.get('/api/v1/audit', async () => ({
    entries: [{ event: 'test', level: 'info', message: 'Test event' }],
  }));

  mockCore.post('/api/v1/audit', async () => ({ message: 'Logged' }));

  mockCore.get('/api/v1/soul/personality', async () => ({
    personality: { id: '1', name: 'FRIDAY', systemPrompt: 'I am FRIDAY' },
  }));

  mockCore.get('/api/v1/integrations', async () => ({
    integrations: [],
  }));

  mockCore.post('/api/v1/mcp/servers', async () => ({
    server: { id: 'mcp-test-123' },
  }));

  mockCore.delete('/api/v1/mcp/servers/:id', async () => ({
    message: 'Removed',
  }));

  await mockCore.listen({ host: '127.0.0.1', port: 0 });
  const addr = mockCore.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  mockCoreUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  if (mcpServer) await mcpServer.stop();
  if (mockCore) await mockCore.close();
});

describe('e2e integration', () => {
  it('should start MCP service with mock core', async () => {
    const client = new CoreApiClient({ coreUrl: mockCoreUrl, apiKey: 'sck_test-service-token' });
    mcpServer = new McpServiceServer({ config: makeConfig(), coreClient: client });
    await mcpServer.start();

    const res = await mcpServer.getApp().inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json().service).toBe('secureyeoman-mcp');
  });

  it('should reject unauthenticated MCP requests', async () => {
    const res = await mcpServer.getApp().inject({
      method: 'POST',
      url: '/mcp/v1',
      payload: { jsonrpc: '2.0', method: 'tools/list', id: 1 },
    });
    expect(res.statusCode).toBe(401);
  });

  it('should reject invalid token on MCP requests', async () => {
    const res = await mcpServer.getApp().inject({
      method: 'POST',
      url: '/mcp/v1',
      headers: { authorization: 'Bearer invalid-token' },
      payload: { jsonrpc: '2.0', method: 'tools/list', id: 1 },
    });
    expect(res.statusCode).toBe(401);
  });

  it('checks the arguments of direct tool calls and fills in defaults', async () => {
    const call = (args: unknown) =>
      mcpServer.getApp().inject({
        method: 'POST',
        url: '/api/v1/internal/tool-call',
        headers: { authorization: 'Bearer valid-user-token' },
        payload: { name: 'knowledge_search', arguments: args },
      });

    const answer = JSON.parse((await call({ query: 'x' })).json().content[0].text);
    expect(answer.query).toMatchObject({ search: 'x', limit: '10' });

    for (const args of [{}, { query: 7 }, { query: 'x', limit: 5000 }, 'x']) {
      const refused = (await call(args)).json();
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain('Invalid arguments for tool "knowledge_search"');
    }
  });

  it('names to core the personality that core calls a tool for, and only that one', async () => {
    const runWorkflow = async (headers: Record<string, string>) => {
      const res = await mcpServer.getApp().inject({
        method: 'POST',
        url: '/api/v1/internal/tool-call',
        headers: { authorization: 'Bearer valid-user-token', ...headers },
        payload: { name: 'workflow_run', arguments: { id: 'w1' } },
      });
      return JSON.parse(res.json().content[0].text).actingPersonality;
    };
    const signed = (name: string) => ({ 'x-acting-personality': name });
    expect(
      await Promise.all([runWorkflow(signed('p1')), runWorkflow({}), runWorkflow(signed('p2'))])
    ).toEqual(['p1', null, 'p2']);
  });

  it('does not run a tool through the AGNOS bridge that core would not run itself', async () => {
    const bridge = new McpServiceServer({
      config: makeConfig({
        exposeAgnosTools: true,
        agnosBridgeProfile: 'full',
        agnosRuntimeUrl: mockCoreUrl,
        agnosGatewayUrl: mockCoreUrl,
      }),
      coreClient: new CoreApiClient({ coreUrl: mockCoreUrl, apiKey: 'sck_test-service-token' }),
    });
    await bridge.start();
    const call = async (name: string, args: unknown, headers = {}) => {
      const res = await bridge.getApp().inject({
        method: 'POST',
        url: '/api/v1/internal/tool-call',
        headers: { authorization: 'Bearer valid-user-token', ...headers },
        payload: { name: 'agnos_bridge_call', arguments: { tool_name: name, arguments: args } },
      });
      return res.json();
    };
    const p1 = { 'x-acting-personality': 'p1' };
    expect((await call('knowledge_search', { query: 'x' }, p1)).isError).toBeUndefined();
    expect((await call('task_list', {})).isError).toBeUndefined();
    for (const refused of [
      await call('task_list', {}, p1),
      await call('workflow_run', { id: 'w1' }, p1),
      await call('workflow_run', { id: 'w1' }),
    ]) {
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain('switched off');
    }
    await bridge.stop();
  });

  it('should auto-register with core when enabled', async () => {
    const client = new CoreApiClient({ coreUrl: mockCoreUrl, apiKey: 'sck_test-service-token' });
    const autoRegServer = new McpServiceServer({
      config: makeConfig({ autoRegister: true }),
      coreClient: client,
    });
    await autoRegServer.start();

    // Health check should work
    const res = await autoRegServer.getApp().inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);

    await autoRegServer.stop();
  });

  it('health endpoint should include transport info', async () => {
    const res = await mcpServer.getApp().inject({ method: 'GET', url: '/health' });
    expect(res.json().transport).toBe('streamable-http');
    expect(res.json().version).toBe(MCP_VERSION);
  });

  it('core client should be accessible from server', () => {
    expect(mcpServer.getCoreClient()).toBeDefined();
  });

  it('proxy auth should be accessible from server', () => {
    expect(mcpServer.getAuth()).toBeDefined();
  });

  it('MCP server should be accessible from server', () => {
    expect(mcpServer.getMcpServer()).toBeDefined();
  });

  it('should handle core healthcheck correctly', async () => {
    const client = new CoreApiClient({ coreUrl: mockCoreUrl, apiKey: 'sck_test' });
    const healthy = await client.healthCheck();
    expect(healthy).toBe(true);
  });

  it('should detect unreachable core', async () => {
    const client = new CoreApiClient({ coreUrl: 'http://127.0.0.1:1', apiKey: 'sck_test' });
    const healthy = await client.healthCheck();
    expect(healthy).toBe(false);
  });

  it('should stop cleanly', async () => {
    await mcpServer.stop();
    // Restart for any remaining tests
    const client = new CoreApiClient({ coreUrl: mockCoreUrl, apiKey: 'sck_test-service-token' });
    mcpServer = new McpServiceServer({ config: makeConfig(), coreClient: client });
    await mcpServer.start();
  });
});
