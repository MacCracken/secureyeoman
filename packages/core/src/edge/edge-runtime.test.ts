import { connect } from 'node:net';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { localServer } from '../agent/__tests__/local-server.js';
import { VERSION } from '../version.js';
import { EdgeRuntime } from './edge-runtime.js';

const a2a = vi.hoisted(() => ({ enabled: false }));
vi.mock('../config/loader.js', () => ({
  loadConfig: () => ({
    // An edge node has no database; nothing listens there.
    core: { database: { host: '127.0.0.1', port: 1, database: 'none' } },
    gateway: { host: '0.0.0.0', port: 0 },
    a2a,
  }),
}));

vi.mock('../logging/logger.js', () => {
  const logger = { info() {}, debug() {}, warn() {}, error() {}, child: () => logger };
  return { initializeLogger: () => logger };
});

describe('EdgeRuntime', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('getCapabilities', () => {
    it('returns system capabilities', () => {
      const runtime = new EdgeRuntime();
      const caps = runtime.getCapabilities();

      expect(caps).toHaveProperty('nodeId');
      expect(caps.nodeId).toHaveLength(16);
      expect(caps).toHaveProperty('hostname');
      expect(caps).toHaveProperty('arch');
      expect(caps).toHaveProperty('platform');
      expect(caps).toHaveProperty('totalMemoryMb');
      expect(caps.totalMemoryMb).toBeGreaterThan(0);
      expect(caps).toHaveProperty('cpuCores');
      expect(caps.cpuCores).toBeGreaterThan(0);
      expect(caps).toHaveProperty('hasGpu');
      expect(caps).toHaveProperty('tags');
      expect(Array.isArray(caps.tags)).toBe(true);
    });

    it('generates a stable node ID', () => {
      const runtime = new EdgeRuntime();
      const caps1 = runtime.getCapabilities();
      const caps2 = runtime.getCapabilities();
      expect(caps1.nodeId).toBe(caps2.nodeId);
    });

    it('includes arch tag', () => {
      const runtime = new EdgeRuntime();
      const caps = runtime.getCapabilities();
      const archTags = caps.tags.filter((t) => t === 'arm64' || t === 'x64');
      expect(archTags.length).toBeGreaterThan(0);
    });
  });

  describe('a running node', () => {
    let runtime: EdgeRuntime;
    let port: number;
    beforeEach(async () => {
      vi.stubEnv('SECUREYEOMAN_EDGE_URL', undefined);
      a2a.enabled = true;
      runtime = new EdgeRuntime({ host: '127.0.0.1' });
      await runtime.initialize();
      const { url } = await runtime.registerWithParent(await echo());
      port = Number(new URL(url).port);
    });
    afterEach(async () => {
      await runtime.shutdown();
      vi.unstubAllEnvs();
    });

    /** A parent that takes every peer, and the requests that it got. */
    let parent: Awaited<ReturnType<typeof localServer>> | undefined;
    const echo = async () => {
      parent = await localServer(({ body }) => ({
        peer: { id: 'x', ...body, status: 'unknown' },
      }));
      return parent.url;
    };
    afterEach(async () => {
      await parent?.close();
    });

    const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`);
    const receive = (body: string) =>
      fetch(`http://127.0.0.1:${port}/api/v1/a2a/receive`, { method: 'POST', body });

    it('needs no database', async () => {
      expect(await (await get('/health')).json()).toMatchObject({ status: 'ok', mode: 'edge' });
      expect((await get('/api/v1/soul/personalities')).status).toBe(404);
      const { capabilities } = (await (await get('/api/v1/a2a/capabilities')).json()) as any;
      expect(capabilities.nodeId).toHaveLength(16);
    });

    it('registers the node that runs, also from a runtime that was not started', async () => {
      const [{ route, body }] = parent!.requests as [any];
      expect(route).toBe('POST /api/v1/a2a/peers/local');
      expect(body.url).toBe(`http://127.0.0.1:${port}`);
      expect(await (await get('/.well-known/a2a-agent')).json()).toMatchObject({ id: body.id });

      await new EdgeRuntime({ port }).registerWithParent(parent!.url);
      expect(parent!.requests[1]!.body).toEqual(body);
    });

    it('registers the address that the operator set', async () => {
      vi.stubEnv('SECUREYEOMAN_EDGE_URL', 'http://edge.test:18789');
      await new EdgeRuntime().registerWithParent(parent!.url);
      expect(parent!.requests[1]!.body.url).toBe('http://edge.test:18789');
      await expect(
        new EdgeRuntime({ publicUrl: '', host: '127.0.0.1' }).registerWithParent('http://p.invalid')
      ).rejects.toThrow('Set SECUREYEOMAN_EDGE_URL');
    });

    it('tells the parent what sy-core puts into its fleet', () => {
      const { capabilities, version } = parent!.requests[0]!.body;
      expect(capabilities).toEqual(new EdgeRuntime().getCapabilities());
      expect(version).toBe(VERSION);
    });

    it('answers messages, and claims no task done', async () => {
      expect((await receive('{"type":"a2a:heartbeat"}')).status).toBe(200);
      expect((await receive('{"type":"a2a:delegate"}')).status).toBe(501);
      expect((await receive('{')).status).toBe(400);
      expect((await receive(JSON.stringify({ type: 'x'.repeat(3_000_000) }))).status).toBe(413);
      a2a.enabled = false;
      expect((await receive('{"type":"a2a:heartbeat"}')).status).toBe(503);
    });

    it('does not wait for a request that never ends', async () => {
      const client = connect(port, '127.0.0.1');
      client.on('error', () => undefined);
      client.write('POST /api/v1/a2a/receive HTTP/1.1\r\nHost: x\r\nContent-Length: 9\r\n\r\n{');
      await new Promise((resolve) => setTimeout(resolve, 100));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const stopped = runtime.shutdown();
      // Docker kills whatever takes 10 s.
      vi.advanceTimersByTime(9_000);
      vi.useRealTimers();
      await stopped;
    });

    it('stops listening', async () => {
      await runtime.shutdown();
      await expect(
        new Promise((resolve, reject) => {
          connect(port, '127.0.0.1').on('connect', resolve).on('error', reject);
        })
      ).rejects.toThrow('ECONNREFUSED');
    });
  });
});
