import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Hoisted Mocks ────────────────────────────────────────────

const { mockRunMcpServer } = vi.hoisted(() => ({
  mockRunMcpServer: vi.fn().mockResolvedValue(0),
}));

vi.mock('@secureyeoman/mcp/cli', () => ({
  runMcpServer: mockRunMcpServer,
}));

// ─── Tests ────────────────────────────────────────────────────

import { mcpServerCommand } from './mcp-server.js';

function makeCtx(argv: string[] = []) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    argv,
    stdout: { write: (s: string) => out.push(s) },
    stderr: { write: (s: string) => err.push(s) },
    out,
    err,
  };
}

describe('mcpServerCommand', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.clearAllMocks();
    mockRunMcpServer.mockResolvedValue(0);
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('has correct name and description', () => {
    expect(mcpServerCommand.name).toBe('mcp-server');
    expect(mcpServerCommand.description).toContain('MCP');
  });

  it('has correct usage string', () => {
    expect(mcpServerCommand.usage).toContain('mcp-server');
  });

  describe('when @secureyeoman/mcp is available', () => {
    it('gives the options to the service, which reads the environment', async () => {
      let seen: (string | undefined)[] = [];
      mockRunMcpServer.mockImplementation(() => {
        seen = [process.env.MCP_TRANSPORT, process.env.MCP_HOST, process.env.MCP_PORT];
        return Promise.resolve(0);
      });
      const ctx = makeCtx(['--transport', 'stdio', '--host', '0.0.0.0', '--port=8080']);
      expect(await mcpServerCommand.run(ctx as any)).toBe(0);
      expect(seen).toEqual(['stdio', '0.0.0.0', '8080']);
    });

    it.each([
      ['--port', 'abc'],
      ['--transport', 'sse'],
    ])('refuses %s %s', async (flag, value) => {
      const ctx = makeCtx([flag, value]);
      expect(await mcpServerCommand.run(ctx as any)).toBe(1);
      expect(ctx.err.join('')).toContain(`Invalid value for ${flag}: ${value}`);
      expect(mockRunMcpServer).not.toHaveBeenCalled();
    });

    it('prints help and starts nothing with --help', async () => {
      const ctx = makeCtx(['--help']);
      expect(await mcpServerCommand.run(ctx as any)).toBe(0);
      expect(ctx.out.join('')).toContain('--transport');
      expect(mockRunMcpServer).not.toHaveBeenCalled();
    });

    it('refuses an option that does not exist', async () => {
      const ctx = makeCtx(['--prot', '8080']);
      expect(await mcpServerCommand.run(ctx as any)).toBe(1);
      expect(ctx.err.join('')).toContain('Unknown option: --prot');
      expect(mockRunMcpServer).not.toHaveBeenCalled();
    });

    it('returns 0 on success', async () => {
      const ctx = makeCtx([]);
      const code = await mcpServerCommand.run(ctx as any);
      expect(code).toBe(0);
    });

    it('returns non-zero exit code from runMcpServer', async () => {
      mockRunMcpServer.mockResolvedValue(2);
      const ctx = makeCtx([]);
      const code = await mcpServerCommand.run(ctx as any);
      expect(code).toBe(2);
    });
  });
});
