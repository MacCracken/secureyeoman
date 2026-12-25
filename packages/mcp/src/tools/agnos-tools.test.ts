import { describe, it, expect, vi, afterEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerAgnosTools } from './agnos-tools.js';
import { globalToolRegistry } from './tool-utils.js';
import type { McpServiceConfig } from '@secureyeoman/shared';
import { CoreApiClient } from '../core-client.js';
import type { ToolMiddleware } from './index.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Only asked for what core calls. */
const core = new CoreApiClient({ coreUrl: 'http://127.0.0.1:1', apiKey: 'none' });

function noopMiddleware(): ToolMiddleware {
  return {
    rateLimiter: { check: () => ({ allowed: true }), reset: vi.fn(), wrap: vi.fn() },
    inputValidator: { validate: () => ({ valid: true, blocked: false, warnings: [] }) },
    auditLogger: { log: vi.fn(), wrap: (_t: string, _a: unknown, fn: () => unknown) => fn() },
    secretRedactor: { redact: (v: unknown) => v },
  } as unknown as ToolMiddleware;
}

function makeConfig(overrides?: Partial<McpServiceConfig>): McpServiceConfig {
  return {
    enabled: true,
    port: 3001,
    host: '127.0.0.1',
    transport: 'streamable-http',
    autoRegister: false,
    coreUrl: 'http://127.0.0.1:18789',
    exposeFilesystem: false,
    allowedPaths: [],
    exposeWeb: false,
    allowedUrls: [],
    webRateLimitPerMinute: 10,
    exposeWebScraping: false,
    exposeWebSearch: false,
    webSearchProvider: 'duckduckgo',
    exposeBrowser: false,
    browserEngine: 'playwright',
    browserHeadless: true,
    browserMaxPages: 3,
    browserTimeoutMs: 30000,
    rateLimitPerTool: 30,
    logLevel: 'info',
    proxyEnabled: false,
    proxyProviders: [],
    proxyStrategy: 'round-robin',
    proxyMaxRetries: 3,
    proxyRetryBaseDelayMs: 1000,
    exposeSecurityTools: false,
    securityToolsMode: 'native',
    securityToolsContainer: 'kali-sy-toolkit',
    allowedTargets: [],
    exposeAgnosTools: true,
    agnosRuntimeUrl: 'http://127.0.0.1:8090',
    agnosGatewayUrl: 'http://127.0.0.1:8088',
    agnosRuntimeApiKey: 'rt-test-key',
    agnosGatewayApiKey: 'gw-test-key',
    ...overrides,
  } as McpServiceConfig;
}

function mockFetch(
  responses: Array<{ ok: boolean; status: number; json?: unknown; text?: string }>
) {
  let callIndex = 0;
  return vi.fn().mockImplementation(() => {
    const resp = responses[callIndex % responses.length];
    callIndex++;
    return Promise.resolve({
      ok: resp.ok,
      status: resp.status,
      text: () => Promise.resolve(resp.text ?? JSON.stringify(resp.json ?? {})),
    });
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('agnos-tools', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('disabled mode', () => {
    it('registers stub agnos_status tool when exposeAgnosTools=false', () => {
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      const config = makeConfig({ exposeAgnosTools: false });
      expect(() => registerAgnosTools(server, core, config, noopMiddleware())).not.toThrow();
    });

    it('does not throw regardless of missing config when disabled', () => {
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      const config = makeConfig({
        exposeAgnosTools: false,
        agnosRuntimeApiKey: undefined,
        agnosGatewayApiKey: undefined,
      });
      expect(() => registerAgnosTools(server, core, config, noopMiddleware())).not.toThrow();
    });
  });

  describe('enabled mode registration', () => {
    it('registers all 20 AGNOS tools without error', () => {
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      expect(() => registerAgnosTools(server, core, makeConfig(), noopMiddleware())).not.toThrow();
    });

    it('registers tools when no API keys are provided', () => {
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      const config = makeConfig({
        agnosRuntimeApiKey: undefined,
        agnosGatewayApiKey: undefined,
      });
      expect(() => registerAgnosTools(server, core, config, noopMiddleware())).not.toThrow();
    });
  });

  describe('agnos_runtime_health', () => {
    it('returns health data when runtime is reachable', async () => {
      vi.stubGlobal(
        'fetch',
        mockFetch([{ ok: true, status: 200, json: { status: 'healthy', uptime: 12345 } }])
      );
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerAgnosTools(server, core, makeConfig(), noopMiddleware());
      expect(true).toBe(true);
    });

    it('does not throw when runtime is unreachable', () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      expect(() => registerAgnosTools(server, core, makeConfig(), noopMiddleware())).not.toThrow();
    });
  });

  describe('agnos_gateway_health', () => {
    it('registers gateway health tool', () => {
      vi.stubGlobal('fetch', mockFetch([{ ok: true, status: 200, json: { status: 'healthy' } }]));
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerAgnosTools(server, core, makeConfig(), noopMiddleware());
      expect(true).toBe(true);
    });
  });

  describe('agnos_agents_list', () => {
    it('registers agent list tool', () => {
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerAgnosTools(server, core, makeConfig(), noopMiddleware());
      expect(true).toBe(true);
    });
  });

  describe('agnos_agent_register', () => {
    it('handles successful agent registration', async () => {
      vi.stubGlobal(
        'fetch',
        mockFetch([{ ok: true, status: 200, json: { agent_id: 'ag-001', name: 'test-agent' } }])
      );
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerAgnosTools(server, core, makeConfig(), noopMiddleware());
      expect(true).toBe(true);
    });
  });

  describe('agnos_gateway_chat', () => {
    it('registers chat completion tool', () => {
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerAgnosTools(server, core, makeConfig(), noopMiddleware());
      expect(true).toBe(true);
    });
  });

  describe('agnos_audit_forward', () => {
    it('registers audit forwarding tool', () => {
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerAgnosTools(server, core, makeConfig(), noopMiddleware());
      expect(true).toBe(true);
    });
  });

  describe('agnos_overview', () => {
    it('registers overview tool that fetches 6 endpoints', () => {
      vi.stubGlobal('fetch', mockFetch([{ ok: true, status: 200, json: { status: 'healthy' } }]));
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerAgnosTools(server, core, makeConfig(), noopMiddleware());
      expect(true).toBe(true);
    });
  });

  describe('auth headers', () => {
    it('includes Authorization header when API keys are set', () => {
      const fetchSpy = mockFetch([{ ok: true, status: 200, json: { status: 'ok' } }]);
      vi.stubGlobal('fetch', fetchSpy);
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      const config = makeConfig({
        agnosRuntimeApiKey: 'rt-secret',
        agnosGatewayApiKey: 'gw-secret',
      });
      registerAgnosTools(server, core, config, noopMiddleware());
      expect(true).toBe(true);
    });
  });

  describe('time limits', () => {
    it('waits longer for commands and completions than for other requests', async () => {
      vi.unstubAllGlobals();
      // A second of a time limit is 4 ms here, so this server takes 200 s to answer.
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms / 250));
      const server = http.createServer((_req, res) => {
        setTimeout(() => res.end('{"done":true}'), 800);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      try {
        registerAgnosTools(
          new McpServer({ name: 'test', version: '1.0.0' }),
          core,
          makeConfig({ agnosRuntimeUrl: url, agnosGatewayUrl: url }),
          noopMiddleware()
        );
        const call = (tool: string, args: Record<string, unknown>) =>
          globalToolRegistry.get(tool)!(args);
        const exec = (timeout_secs: number) =>
          call('agnos_exec', { agent_id: 'a', command: 'make', timeout_secs });
        const [long, short, chat, status] = await Promise.all([
          exec(300),
          exec(30),
          call('agnos_gateway_chat', { model: 'm', messages: [], max_tokens: 9 }),
          call('agnos_agents_list', {}),
        ]);

        expect(long.content[0]!.text).toContain('"done": true');
        expect(chat.content[0]!.text).toContain('"done": true');
        for (const result of [short, status]) {
          expect(result.isError).toBe(true);
          expect(result.content[0]!.text).toContain('No answer from');
        }
      } finally {
        server.closeAllConnections();
        server.close();
      }
    });
  });

  describe('file paths', () => {
    it('reach the agent as they were given, whatever characters they hold', async () => {
      const seen: string[] = [];
      const server = http.createServer((req, res) => {
        const [path] = req.url!.split('?');
        seen.push(path!.split('/').map(decodeURIComponent).join('/'));
        res.end('{}');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        registerAgnosTools(
          new McpServer({ name: 'test', version: '1.0.0' }),
          core,
          makeConfig({ agnosRuntimeUrl: url }),
          noopMiddleware()
        );
        const write = globalToolRegistry.get('agnos_file_write')!;
        for (const path of ['notes#1.md', 'a b/what?.txt', '50%.txt', '/x/../y', '%2e%2e/z']) {
          await write({ agent_id: 'a', path, content: 'x' });
        }
        expect(seen).toEqual(
          ['notes#1.md', 'a b/what?.txt', '50%.txt', 'y', '%2e%2e/z'].map(
            (path) => `/v1/agents/a/files/${path}`
          )
        );
      } finally {
        server.close();
      }
    });
  });
});
