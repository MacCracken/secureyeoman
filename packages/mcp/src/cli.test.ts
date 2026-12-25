import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMcpServer } from './cli.js';

describe('runMcpServer', () => {
  const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('MCP_ENABLED', 'true');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each(['', '   '])('stops at once without a key (%j) and asks nobody for one', async (key) => {
    vi.stubEnv('MCP_CORE_API_KEY', key);
    expect(await runMcpServer()).toBe(1);
    expect(stderr.mock.calls.flat().join()).toContain('MCP_CORE_API_KEY is not set');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops at once with a key that core would ignore for its length', async () => {
    vi.stubEnv('MCP_CORE_API_KEY', ` ${'k'.repeat(31)} `);
    expect(await runMcpServer()).toBe(1);
    const message = stderr.mock.calls.flat().join();
    expect(message).toContain('MCP_CORE_API_KEY has 31 characters');
    expect(message).not.toContain('kkk');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // The client of core alone accepts a self-signed certificate in development.
  it('finds a core at once that only its own client can reach', async () => {
    vi.stubEnv('MCP_CORE_API_KEY', 'k'.repeat(32));
    vi.stubEnv('MCP_TRANSPORT', 'streamable-http');
    let healthy = true;
    fetchMock.mockImplementation((url: string, init?: { dispatcher?: unknown }) => {
      if (!init?.dispatcher) return Promise.reject(new TypeError('fetch failed'));
      if (!url.endsWith('/health')) return Promise.resolve(new Response('{}', { status: 404 }));
      const status = healthy ? 200 : 503;
      healthy = false; // ends the start
      return Promise.resolve(new Response(null, { status }));
    });
    expect(await runMcpServer()).toBe(1);
    expect(stderr.mock.calls.flat().join()).not.toContain('waiting for core');
    expect(stderr.mock.calls.flat().join()).toContain('Core service unreachable');
  });

  it('keeps stdout free for the protocol', async () => {
    vi.stubEnv('MCP_ENABLED', 'false');
    expect(await runMcpServer()).toBe(0);
    expect(stderr).toHaveBeenCalledOnce();
    expect(stdout).not.toHaveBeenCalled();
  });
});
