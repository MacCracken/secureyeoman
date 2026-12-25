import { describe, it, expect, vi } from 'vitest';
import { AutoRegistration } from './auto-register.js';
import { fakeCore } from '../test-support/fake-core.js';
import type { CoreApiClient } from '../core-client.js';
import type { McpServiceConfig } from '@secureyeoman/shared';

function mockClient(overrides?: Partial<CoreApiClient>): CoreApiClient {
  return {
    post: vi.fn().mockResolvedValue({ server: { id: 'mcp-123' } }),
    delete: vi.fn().mockResolvedValue({ message: 'Removed' }),
    get: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
    healthCheck: vi.fn().mockResolvedValue(true),
    ...overrides,
  } as unknown as CoreApiClient;
}

function makeConfig(overrides?: Partial<McpServiceConfig>): McpServiceConfig {
  return {
    enabled: true,
    port: 3001,
    host: '127.0.0.1',
    transport: 'streamable-http',
    autoRegister: true,
    coreUrl: 'http://127.0.0.1:18789',
    exposeFilesystem: false,
    allowedPaths: [],
    rateLimitPerTool: 30,
    logLevel: 'info',
    ...overrides,
  };
}

describe('AutoRegistration', () => {
  it('should register with core on boot', async () => {
    const client = mockClient();
    const reg = new AutoRegistration(client, makeConfig());

    const id = await reg.register();
    expect(id).toBe('mcp-123');
    expect(client.post).toHaveBeenCalledWith(
      '/api/v1/mcp/servers',
      expect.objectContaining({
        name: 'YEOMAN MCP',
        transport: 'streamable-http',
        enabled: true,
      })
    );
  });

  it('should skip registration when autoRegister=false', async () => {
    const client = mockClient();
    const reg = new AutoRegistration(client, makeConfig({ autoRegister: false }));

    const id = await reg.register();
    expect(id).toBeNull();
    expect(client.post).not.toHaveBeenCalled();
  });

  it('should deregister on shutdown', async () => {
    const client = mockClient();
    const reg = new AutoRegistration(client, makeConfig());

    await reg.register();
    const result = await reg.deregister();
    expect(result).toBe(true);
    expect(client.delete).toHaveBeenCalledWith('/api/v1/mcp/servers/mcp-123');
  });

  it('deregisters from a core that confirms without a body', async () => {
    const { client, requests } = fakeCore({
      'POST /api/v1/mcp/servers': { server: { id: 'mcp-1' } },
      'DELETE /api/v1/mcp/servers/mcp-1': () => new Response(null, { status: 204 }),
    });
    try {
      const reg = new AutoRegistration(client, makeConfig());
      await reg.register();
      expect(await reg.deregister()).toBe(true);
      expect(requests).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('should return false when deregistering without prior registration', async () => {
    const client = mockClient();
    const reg = new AutoRegistration(client, makeConfig());

    const result = await reg.deregister();
    expect(result).toBe(false);
    expect(client.delete).not.toHaveBeenCalled();
  });

  it('should throw on registration failure', async () => {
    const client = mockClient({
      post: vi.fn().mockRejectedValue(new Error('Connection refused')),
    } as unknown as Partial<CoreApiClient>);
    const reg = new AutoRegistration(client, makeConfig());

    await expect(reg.register()).rejects.toThrow('Auto-registration failed');
  });

  it('should handle deregistration failure gracefully', async () => {
    const client = mockClient({
      delete: vi.fn().mockRejectedValue(new Error('Server error')),
    } as unknown as Partial<CoreApiClient>);
    const reg = new AutoRegistration(client, makeConfig());

    await reg.register();
    const result = await reg.deregister();
    expect(result).toBe(false);
  });

  it('should track the registered ID', async () => {
    const client = mockClient();
    const reg = new AutoRegistration(client, makeConfig());

    expect(reg.getRegisteredId()).toBeNull();
    await reg.register();
    expect(reg.getRegisteredId()).toBe('mcp-123');
    await reg.deregister();
    expect(reg.getRegisteredId()).toBeNull();
  });
});
