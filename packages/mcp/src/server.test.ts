import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { McpServiceServer } from './server.js';
import { CoreApiClient } from './core-client.js';
import { encryptSshKey } from './utils/ssh-crypto.js';
import type { McpServiceConfig } from '@secureyeoman/shared';

function makeConfig(overrides?: Partial<McpServiceConfig>): McpServiceConfig {
  return {
    enabled: true,
    port: 0, // OS-assigned
    host: '127.0.0.1',
    transport: 'streamable-http',
    autoRegister: false,
    coreUrl: 'http://127.0.0.1:18789',
    tokenSecret: 'a-test-secret-that-is-at-least-32-characters',
    exposeFilesystem: false,
    allowedPaths: [],
    rateLimitPerTool: 30,
    logLevel: 'info',
    ...overrides,
  };
}

function mockCoreClient(): CoreApiClient {
  const client = new CoreApiClient({ coreUrl: 'http://127.0.0.1:18789', apiKey: 'sck_test' });
  vi.spyOn(client, 'healthCheck').mockResolvedValue(true);
  vi.spyOn(client, 'get').mockResolvedValue({});
  vi.spyOn(client, 'post').mockResolvedValue({ server: { id: 'test-id' } });
  vi.spyOn(client, 'delete').mockResolvedValue({});
  return client;
}

describe('McpServiceServer', () => {
  let server: McpServiceServer;
  let client: CoreApiClient;

  beforeEach(() => {
    client = mockCoreClient();
  });

  it('should create a server instance', () => {
    server = new McpServiceServer({ config: makeConfig(), coreClient: client });
    expect(server).toBeDefined();
    expect(server.getApp()).toBeDefined();
    expect(server.getMcpServer()).toBeDefined();
  });

  it('should start and stop successfully', async () => {
    server = new McpServiceServer({ config: makeConfig(), coreClient: client });
    await server.start();

    // Health endpoint should work
    const res = await server.getApp().inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json().service).toBe('secureyeoman-mcp');

    await server.stop();
  });

  it('should throw when core is unreachable', async () => {
    vi.spyOn(client, 'healthCheck').mockResolvedValue(false);
    server = new McpServiceServer({ config: makeConfig(), coreClient: client });

    await expect(server.start()).rejects.toThrow('Core service unreachable');
  });

  describe('the GitHub SSH key', () => {
    let home: string;
    let keyPath: string;

    beforeEach(async () => {
      home = await mkdtemp(join(tmpdir(), 'mcp-home-'));
      vi.stubEnv('HOME', home);
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      keyPath = join(home, '.ssh/yeoman_github_ed25519');
      await mkdir(join(home, '.ssh'));
      await writeFile(keyPath, 'local key', { mode: 0o644 });
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      await rm(home, { recursive: true, force: true });
    });

    it.each([
      ['has no route for stored keys', () => Promise.reject(new Error('Core API error 404'))],
      ['has stored none', () => Promise.resolve({ keys: [] })],
    ])('stays on disk when core %s', async (_name, answer) => {
      vi.spyOn(client, 'get').mockImplementation(answer);
      server = new McpServiceServer({ config: makeConfig(), coreClient: client });
      await server.start();
      await server.stop();
      expect(await readFile(keyPath, 'utf8')).toBe('local key');
    });

    it('is replaced by the stored copy, for its owner only, until the service stops', async () => {
      const config = makeConfig();
      const ciphertext = encryptSshKey('stored key', config.tokenSecret!);
      vi.spyOn(client, 'get').mockResolvedValue({ keys: [{ name: 'GITHUB_SSH_X', ciphertext }] });
      server = new McpServiceServer({ config, coreClient: client });
      await server.start();
      expect(await readFile(keyPath, 'utf8')).toBe('stored key');
      expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
      await server.stop();
      await expect(stat(keyPath)).rejects.toThrow('ENOENT');
    });
  });

  it('should warn when auto-registration fails but still start', async () => {
    vi.spyOn(client, 'post').mockRejectedValue(new Error('Registration failed'));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    server = new McpServiceServer({
      config: makeConfig({ autoRegister: true }),
      coreClient: client,
    });
    await server.start();

    const calls = stderrSpy.mock.calls.map((c) => String(c[0]));
    expect(calls.some((c) => c.includes('Auto-registration warning'))).toBe(true);
    await server.stop();
    stderrSpy.mockRestore();
  });

  it('should include transport in health response', async () => {
    server = new McpServiceServer({ config: makeConfig(), coreClient: client });
    await server.start();

    const res = await server.getApp().inject({ method: 'GET', url: '/health' });
    expect(res.json().transport).toBe('streamable-http');

    await server.stop();
  });

  it('should register streamable-http transport routes', async () => {
    server = new McpServiceServer({ config: makeConfig(), coreClient: client });
    await server.start();

    // POST /mcp/v1 without auth should return 401
    const res = await server.getApp().inject({ method: 'POST', url: '/mcp/v1', payload: {} });
    expect(res.statusCode).toBe(401);

    await server.stop();
  });

  it('should expose core client', () => {
    server = new McpServiceServer({ config: makeConfig(), coreClient: client });
    expect(server.getCoreClient()).toBe(client);
  });
});
