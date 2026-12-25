import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localServer, type LocalServer } from '../agent/__tests__/local-server.js';
import { registerA2ARoutes } from './a2a-routes.js';
import { A2AManager } from './manager.js';
import { isLoopbackHost, peerIdOf, registerWithParent } from './parent-registration.js';
import type { A2AStorage } from './storage.js';
import type { PeerAgent } from './types.js';

const AGENT = { id: 'node-8099', name: 'node', publicKey: '', capabilities: [] };

describe('isLoopbackHost', () => {
  it.each(['localhost', 'LOCALHOST', '127.0.0.1', '127.9.9.9', '::1', '[::1]'])('%s', (host) => {
    expect(isLoopbackHost(host)).toBe(true);
  });
  it.each(['0.0.0.0', '::', '', '10.0.0.1', '127.example.com', 'localhost.example.com'])(
    'not %j',
    (host) => {
      expect(isLoopbackHost(host)).toBe(false);
    }
  );
});

describe('peerIdOf', () => {
  it('stays the same for an address that the operator set, whatever container is behind it', () => {
    const url = 'http://sy-agent:8099';
    expect(peerIdOf(url, 'container-1', 8099)).toBe(peerIdOf(url, 'container-2', 8099));
    expect(peerIdOf(url, 'n', 1)).not.toBe(peerIdOf('http://other:8099', 'n', 1));
    expect(peerIdOf(undefined, 'n', 1)).not.toBe(peerIdOf(undefined, 'n', 2));
  });
});

describe('registerWithParent', () => {
  let agent: LocalServer;
  let port: number;
  beforeEach(async () => {
    agent = await localServer(({ route }) =>
      route === 'GET /.well-known/a2a-agent' ? AGENT : undefined
    );
    port = Number(new URL(agent.url).port);
  });
  afterEach(async () => {
    await agent.close();
  });

  /** Makes what listens at `url` answer under a name that is no loopback address. */
  const nameServer = (name: string, url: string) => {
    const real = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((to, init) =>
      real(String(to).replace(name, url), init)
    );
    return name;
  };
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const register = (parentUrl: string, options = {}) =>
    registerWithParent({
      parentUrl,
      publicUrlEnv: 'THE_ENV',
      host: '0.0.0.0',
      port,
      peerId: AGENT.id,
      ...options,
    });

  describe('at the gateway', () => {
    let gateway: FastifyInstance;
    let gatewayUrl: string;
    let peers: Map<string, PeerAgent>;
    beforeEach(async () => {
      peers = new Map();
      const storage = {
        addPeer: async (peer: PeerAgent) => {
          peers.set(peer.id, peer);
          return peer;
        },
        getPeer: async (id: string) => peers.get(id) ?? null,
        removePeer: async (id: string) => peers.delete(id),
      } as unknown as A2AStorage;
      const deps = { storage, auditChain: { record: async () => undefined } };
      gateway = Fastify();
      registerA2ARoutes(gateway, { a2aManager: new A2AManager({} as never, deps as never) });
      await gateway.listen({ port: 0, host: '127.0.0.1' });
      gatewayUrl = `http://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`;
    });
    afterEach(async () => {
      await gateway.close();
    });

    it('is a trusted peer on the same machine, also when it listens on all addresses', async () => {
      for (const host of ['0.0.0.0', '127.0.0.1', '::', 'localhost']) {
        const { peerId, url } = await register(`${gatewayUrl}/`, { host });
        expect(peerId).toBe(AGENT.id);
        expect(new URL(url).port).toBe(String(port));
      }
      expect(peers.size).toBe(1);
      expect(peers.get(AGENT.id)).toMatchObject({ name: 'node', trustLevel: 'trusted' });
    });

    it('registers nothing when nothing listens there', async () => {
      await agent.close();
      await expect(register(gatewayUrl)).rejects.toThrow(`answers at http://127.0.0.1:${port}`);
      expect(peers.size).toBe(0);
    });

    it('is an untrusted peer under the address that the operator set', async () => {
      const url = nameServer('http://agent.test:8099', agent.url);
      for (const publicUrl of [url, `${url}/`]) {
        expect(await register(gatewayUrl, { publicUrl })).toEqual({
          peerId: AGENT.id,
          url,
          status: 'online',
        });
      }
      expect([...peers.values()]).toMatchObject([{ trustLevel: 'untrusted' }]);
    });

    it('leaves nothing behind when the gateway does not reach it', async () => {
      await expect(
        register(gatewayUrl, { publicUrl: 'http://agent.invalid:8099' })
      ).rejects.toThrow('does not reach this node at http://agent.invalid:8099. Check THE_ENV');
      expect(peers.size).toBe(0);
    });

    it('shows why the gateway refuses', async () => {
      await expect(register(gatewayUrl, { publicUrl: 'http://10.0.0.1:8099' })).rejects.toThrow(
        /\(400\).*private or internal/
      );
    });
  });

  it('does not give a parent elsewhere an address that means the parent itself there', async () => {
    await expect(register('http://parent.invalid:18789')).rejects.toThrow('Set THE_ENV');
    for (const publicUrl of ['agent:8099', 'http://', 'ftp://agent']) {
      await expect(register(agent.url, { publicUrl })).rejects.toThrow('THE_ENV is not an http');
    }
  });

  it('sends an API key where the parent looks for it', async () => {
    const publicUrl = 'http://agent.test:8099';
    const peer = { ...AGENT, url: publicUrl, status: 'online' };
    const parent = await localServer(() => Response.json({ peer }, { status: 201 }));
    await register(parent.url, { publicUrl, token: 'sck_1' });
    await register(parent.url, { publicUrl, token: 'a.jwt' });
    expect(parent.requests[0]!.headers['x-api-key']).toBe('sck_1');
    expect(parent.requests[1]!.headers.authorization).toBe('Bearer a.jwt');
    await parent.close();
  });

  describe('an edge node', () => {
    const node = { capabilities: { nodeId: 'n', hostname: 'pi' }, version: '1.2.3' };
    const elsewhere = (url: string) => nameServer('http://parent.test', url);

    it('needs no address of its own at sy-core, which takes the one it calls from', async () => {
      const parent = await localServer(({ route, body }) =>
        route === 'POST /api/v1/a2a/peers/local'
          ? { peer: { id: 'p', url: body.url.replace('0.0.0.0', '192.168.1.7'), status: 'online' } }
          : undefined
      );
      expect(await register(elsewhere(parent.url), { node })).toEqual({
        peerId: 'p',
        url: `http://192.168.1.7:${port}`,
        status: 'online',
      });
      expect(parent.requests.map((r) => r.body)).toEqual([
        { url: `http://0.0.0.0:${port}`, id: AGENT.id, name: AGENT.name, ...node },
      ]);
      await parent.close();
    });

    it('does not register when it does not run', async () => {
      await agent.close();
      await expect(register('http://parent.test', { node })).rejects.toThrow(
        `answers at http://127.0.0.1:${port}`
      );
    });

    it('is told what the gateway lacks', async () => {
      const parent = await localServer(() => Response.json({ message: 'no' }, { status: 400 }));
      await expect(register(elsewhere(parent.url), { node })).rejects.toThrow(
        /"no".*Set THE_ENV to a host name/
      );
      await parent.close();
    });

    it('comes under the address that the operator set where the parent takes it', async () => {
      const publicUrl = 'http://edge.test:18789';
      for (const [refused, path] of [
        ['', '/local'],
        ['/local', ''],
      ]) {
        const parent = await localServer(({ route, body }) =>
          route === `POST /api/v1/a2a/peers${refused}`
            ? Response.json({}, { status: 400 })
            : { peer: { id: 'p', url: body.url, status: 'online' } }
        );
        expect(await register(parent.url, { node, publicUrl })).toMatchObject({ url: publicUrl });
        expect(parent.requests.at(-1)!.route).toBe(`POST /api/v1/a2a/peers${path}`);
        await parent.close();
      }
    });
  });

  describe('an agent at sy-core', () => {
    const publicUrl = 'http://agent.test:8099';
    let known: string;
    /** What `/peers/local` answers an agent: 400, or 405 up to 0.5.5 */
    let refusal: number;
    let syCore: LocalServer;
    beforeEach(async () => {
      syCore = await localServer(({ route }) => {
        switch (route) {
          case 'POST /api/v1/a2a/peers':
            return Response.json({ error: 'already registered' }, { status: 409 });
          case `GET /api/v1/a2a/peers/${AGENT.id}`:
            return { peer: { ...AGENT, url: known, status: 'online' } };
          default:
            return Response.json({ error: 'add other agents as peers' }, { status: refusal });
        }
      });
    });
    afterEach(async () => {
      await syCore.close();
    });

    it('is still registered after a restart', async () => {
      known = publicUrl;
      expect(await register(syCore.url, { publicUrl })).toEqual({
        peerId: AGENT.id,
        url: publicUrl,
        status: 'online',
      });
    });

    it('is not taken for registered under another address', async () => {
      known = 'http://old.test:8099';
      await expect(register(syCore.url, { publicUrl })).rejects.toThrow(
        'Remove the peer node-8099'
      );
    });

    it.each([400, 405])('says what to set when sy-core answers %i', async (status) => {
      refusal = status;
      await expect(register(syCore.url)).rejects.toThrow(
        /add other agents as peers.*Set THE_ENV to a host name/
      );
    });
  });
});
