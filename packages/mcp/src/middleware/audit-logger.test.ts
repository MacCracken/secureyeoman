import { describe, it, expect, vi } from 'vitest';
import { createAuditLogger } from './audit-logger.js';
import type { CoreApiClient } from '../core-client.js';

function mockClient(): CoreApiClient {
  return {
    post: vi.fn().mockResolvedValue({}),
    get: vi.fn(),
    delete: vi.fn(),
    put: vi.fn(),
    healthCheck: vi.fn(),
  } as unknown as CoreApiClient;
}

describe('audit-logger', () => {
  it('should log an audit entry', async () => {
    const client = mockClient();
    const logger = createAuditLogger(client);

    await logger.log({
      event: 'mcp_tool_call',
      level: 'info',
      message: 'Test log',
    });

    expect(client.post).toHaveBeenCalledWith('/api/v1/audit', {
      event: 'mcp_tool_call',
      level: 'info',
      message: 'Test log',
    });
  });

  it('says so when core does not take a record, without the arguments', async () => {
    const client = mockClient();
    vi.mocked(client.post).mockRejectedValue(new Error('Core API error 403: Forbidden'));
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const logger = createAuditLogger(client);
      await expect(logger.wrap('git_push', { note: 'private text' }, async () => 42)).resolves.toBe(
        42
      );
      const written = stderr.mock.calls.map(([line]) => String(line)).join('');
      expect(written).toContain('NOT stored');
      expect(written).toContain('git_push');
      expect(written).toContain('403');
      expect(written).not.toContain('private text');
    } finally {
      stderr.mockRestore();
    }
  });

  it('records a tool that reports an error in its result as failed', async () => {
    const client = mockClient();
    const failed = { content: [{ type: 'text', text: 'no such file' }], isError: true };
    await createAuditLogger(client).wrap('fs_read', {}, async () => failed);
    expect(vi.mocked(client.post).mock.calls[0]![1]).toMatchObject({
      level: 'error',
      metadata: { toolName: 'fs_read', success: false },
    });
  });

  it('wrap should execute function and log success', async () => {
    const client = mockClient();
    const logger = createAuditLogger(client);

    const result = await logger.wrap('test_tool', { q: 'hello' }, async () => 42);
    expect(result).toBe(42);
    expect(client.post).toHaveBeenCalledWith(
      '/api/v1/audit',
      expect.objectContaining({
        event: 'mcp_tool_call',
        level: 'info',
        metadata: expect.objectContaining({ toolName: 'test_tool', success: true }),
      })
    );
  });

  it('wrap should log errors on failure', async () => {
    const client = mockClient();
    const logger = createAuditLogger(client);

    await expect(
      logger.wrap('failing_tool', {}, async () => {
        throw new Error('Boom');
      })
    ).rejects.toThrow('Boom');

    expect(client.post).toHaveBeenCalledWith(
      '/api/v1/audit',
      expect.objectContaining({
        event: 'mcp_tool_call',
        level: 'error',
        metadata: expect.objectContaining({ toolName: 'failing_tool', success: false }),
      })
    );
  });

  it('wrap should include duration in metadata', async () => {
    const client = mockClient();
    const logger = createAuditLogger(client);

    await logger.wrap('slow_tool', {}, async () => {
      await new Promise((r) => setTimeout(r, 50));
      return 'done';
    });

    expect(client.post).toHaveBeenCalledWith(
      '/api/v1/audit',
      expect.objectContaining({
        metadata: expect.objectContaining({ duration: expect.any(Number) }),
      })
    );
  });
});
