/**
 * Brain Tools — unit tests
 */

import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerBrainTools } from './brain-tools.js';
import type { McpServiceConfig } from '@secureyeoman/shared';
import type { CoreApiClient } from '../core-client.js';
import { connect, fakeCore, passThrough, type SeenRequest } from '../test-support/fake-core.js';
import type { ToolMiddleware } from './index.js';

function mockClient(overrides: Partial<CoreApiClient> = {}): CoreApiClient {
  return {
    get: vi.fn().mockResolvedValue({ entries: [{ id: '1', content: 'test' }] }),
    post: vi.fn().mockResolvedValue({ id: '1', content: 'stored' }),
    put: vi.fn().mockResolvedValue({}),
    delete: vi.fn().mockResolvedValue({}),
    healthCheck: vi.fn().mockResolvedValue(true),
    ...overrides,
  } as unknown as CoreApiClient;
}

function noopMiddleware(): ToolMiddleware {
  return {
    rateLimiter: { check: () => ({ allowed: true }), reset: vi.fn(), wrap: vi.fn() },
    inputValidator: {
      validate: () => ({ valid: true, blocked: false, warnings: [], injectionScore: 0 }),
    },
    auditLogger: { log: vi.fn(), wrap: (_t: string, _a: unknown, fn: () => unknown) => fn() },
    secretRedactor: { redact: (v: unknown) => v },
  } as unknown as ToolMiddleware;
}

const config = { exposeCognitiveMemory: true } as McpServiceConfig;

describe('brain-tools', () => {
  it('answers that the cognitive memory tools are off, without asking core', async () => {
    const { client, requests } = fakeCore();
    const { call } = await connect((server) =>
      registerBrainTools(
        server,
        client,
        { exposeCognitiveMemory: false } as McpServiceConfig,
        passThrough()
      )
    );
    const result = await call('memory_activation_stats');
    expect(result.isError).toBe(true);
    expect(result.text).toContain('MCP_EXPOSE_COGNITIVE_MEMORY');
    expect(requests).toEqual([]);
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('registers all 7 brain tools without throwing', () => {
    const server = new McpServer({ name: 'test', version: '1.0.0' });
    expect(() => registerBrainTools(server, mockClient(), config, noopMiddleware())).not.toThrow();
  });

  describe('against core', () => {
    afterEach(() => void vi.unstubAllGlobals());

    const run = async (tool: string, args: Record<string, unknown>, route: string) => {
      const { client, requests } = fakeCore({ [route]: { ok: true } });
      const { call } = await connect((server) =>
        registerBrainTools(server, client, config, passThrough())
      );
      return { result: await call(tool, args), request: requests[0], requests };
    };

    it('knowledge_search names the query for both cores', async () => {
      const { result, request } = await run(
        'knowledge_search',
        { query: 'security policy', limit: 5 },
        'GET /api/v1/brain/knowledge'
      );
      expect(result.isError).toBe(false);
      expect(request?.query).toEqual({
        q: 'security policy',
        search: 'security policy',
        limit: '5',
      });
    });

    it('memory_recall finds the memories of every type asked for in the gateway', async () => {
      // As its database does: the type is equal to the one named, or nothing matches.
      const stored = [
        { type: 'episodic', content: 'Alice called' },
        { type: 'semantic', content: 'Alice likes tea' },
        { type: 'procedural', content: 'Alice files reports' },
        { type: 'episodic', content: 'Bob called' },
      ];
      const { client } = fakeCore({
        'GET /api/v1/brain/memories': ({ query }: SeenRequest) => ({
          memories: stored.filter(
            ({ type, content }) =>
              content.includes(query.search!) && (query.type === undefined || query.type === type)
          ),
        }),
      });
      const { call } = await connect((server) =>
        registerBrainTools(server, client, config, passThrough())
      );
      const recall = async (types?: string[]) =>
        (await call('memory_recall', { query: 'Alice', types }))
          .json()
          .memories.map(({ content }: { content: string }) => content);

      expect(await recall()).toEqual(['Alice called', 'Alice likes tea', 'Alice files reports']);
      expect(await recall(['semantic', 'episodic'])).toEqual(['Alice likes tea', 'Alice called']);
    });

    it('knowledge_store sends the topic and the source that core asks for', async () => {
      const { result, request } = await run(
        'knowledge_store',
        { content: 'Tea at five', type: 'fact' },
        'POST /api/v1/brain/knowledge'
      );
      expect(result.isError).toBe(false);
      expect(request?.body).toEqual({ topic: 'fact', content: 'Tea at five', source: 'mcp' });
    });

    it('knowledge_get does not reach another route', async () => {
      const { result, requests } = await run(
        'knowledge_get',
        { id: '../../mcp/servers' },
        'GET /api/v1/mcp/servers'
      );
      expect(result.isError).toBe(true);
      expect(requests.map((r) => r.path)).toEqual([
        '/api/v1/brain/knowledge/..%2F..%2Fmcp%2Fservers',
      ]);
    });

    it('memory_associations says when core does not offer it', async () => {
      const { result } = await run('memory_associations', { itemId: 'm1' }, 'none');
      expect(result).toMatchObject({
        isError: true,
        text: 'Tool "memory_associations" failed: This core does not offer this function (GET /api/v1/brain/associations/m1)',
      });
    });
  });

  describe('memory_activation_stats', () => {
    it('calls GET /api/v1/brain/cognitive-stats', async () => {
      const client = mockClient();
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerBrainTools(server, client, config, noopMiddleware());

      const { globalToolRegistry } = await import('./tool-utils.js');
      const handler = globalToolRegistry.get('memory_activation_stats')!;
      await handler({});

      expect(client.get).toHaveBeenCalledWith('/api/v1/brain/cognitive-stats', {});
    });

    it('includes personalityId filter when provided', async () => {
      const client = mockClient();
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerBrainTools(server, client, config, noopMiddleware());

      const { globalToolRegistry } = await import('./tool-utils.js');
      const handler = globalToolRegistry.get('memory_activation_stats')!;
      await handler({ personalityId: 'p-1' });

      expect(client.get).toHaveBeenCalledWith('/api/v1/brain/cognitive-stats', {
        personalityId: 'p-1',
      });
    });
  });

  describe('memory_associations', () => {
    it('calls GET /api/v1/brain/associations/:itemId with query', async () => {
      const client = mockClient();
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerBrainTools(server, client, config, noopMiddleware());

      const { globalToolRegistry } = await import('./tool-utils.js');
      const handler = globalToolRegistry.get('memory_associations')!;
      await handler({ itemId: 'mem-1', limit: 10 });

      expect(client.get).toHaveBeenCalledWith('/api/v1/brain/associations/mem-1', {
        limit: '10',
      });
    });

    it('includes minWeight filter when provided', async () => {
      const client = mockClient();
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerBrainTools(server, client, config, noopMiddleware());

      const { globalToolRegistry } = await import('./tool-utils.js');
      const handler = globalToolRegistry.get('memory_associations')!;
      await handler({ itemId: 'mem-1', limit: 20, minWeight: 0.5 });

      expect(client.get).toHaveBeenCalledWith('/api/v1/brain/associations/mem-1', {
        limit: '20',
        minWeight: '0.5',
      });
    });
  });

  describe('error handling', () => {
    it('returns error when API call fails', async () => {
      const client = mockClient({
        get: vi.fn().mockRejectedValue(new Error('Connection refused')),
      });
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerBrainTools(server, client, config, noopMiddleware());

      const { globalToolRegistry } = await import('./tool-utils.js');
      const handler = globalToolRegistry.get('knowledge_search')!;
      const result = await handler({ query: 'test', limit: 10 });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Connection refused');
    });
  });

  describe('input validation blocking', () => {
    it('returns blocked error for injection attempt', async () => {
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      const mw = noopMiddleware();
      mw.inputValidator.validate = () => ({
        valid: false,
        blocked: true,
        blockReason: 'SQL injection detected',
        warnings: [],
      });
      registerBrainTools(server, mockClient(), config, mw);

      const { globalToolRegistry } = await import('./tool-utils.js');
      const handler = globalToolRegistry.get('knowledge_search')!;
      const result = await handler({ query: "'; DROP TABLE --", limit: 10 });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('SQL injection');
    });
  });
});
