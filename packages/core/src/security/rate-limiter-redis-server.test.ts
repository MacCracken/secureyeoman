/**
 * The limits per client address when they are counted in Redis, with the real client
 * against a stand-in for the server.
 */
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SecurityConfig } from '@secureyeoman/shared';
import { createRateLimiter, createRateLimitHook, type RateLimiterLike } from './rate-limiter.js';

/** As much of Redis as the limiter uses: sorted sets, and MULTI. */
class RedisStandIn {
  readonly sets = new Map<string, Map<string, number>>();
  private readonly sockets = new Set<Socket>();
  private server: Server | null = null;
  /** Take requests and never answer. */
  isStuck = false;

  async listen(port = 0): Promise<number> {
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      socket.on('error', () => undefined);
      let queue: string[] | null = null;
      let received = '';
      socket.on('data', (data) => {
        received += data.toString();
        for (let args = read(); args; args = read()) {
          if (this.isStuck) continue;
          const name = args[0]!.toUpperCase();
          if (name === 'MULTI') {
            queue = [];
            socket.write('+OK\r\n');
          } else if (name === 'EXEC') {
            socket.write(`*${queue!.length}\r\n${queue!.join('')}`);
            queue = null;
          } else if (queue) {
            queue.push(this.run(name, args));
            socket.write('+QUEUED\r\n');
          } else {
            socket.write(this.run(name, args));
          }
        }
      });
      const read = (): string[] | null => {
        const lines = received.split('\r\n');
        const count = Number(/^\*(\d+)$/.exec(lines[0]!)?.[1] ?? NaN);
        if (Number.isNaN(count) || lines.length < count * 2 + 2) return null;
        received = lines.slice(count * 2 + 1).join('\r\n');
        return Array.from({ length: count }, (_, i) => lines[i * 2 + 2]!);
      };
    });
    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', resolve));
    return (this.server.address() as AddressInfo).port;
  }

  private run(name: string, [, key = '', ...rest]: string[]): string {
    const set = this.sets.get(key) ?? new Map<string, number>();
    switch (name) {
      case 'ZADD':
        this.sets.set(key, set.set(rest[1]!, Number(rest[0])));
        return ':1\r\n';
      case 'ZCARD':
        return `:${set.size}\r\n`;
      case 'ZREM':
        return `:${Number(set.delete(rest[0]!))}\r\n`;
      case 'ZREMRANGEBYSCORE':
        for (const [member, score] of set) if (score <= Number(rest[1])) set.delete(member);
        return ':0\r\n';
      case 'EXPIRE':
        return ':1\r\n';
      case 'INFO':
        return '$9\r\nloading:0\r\n';
      default:
        return '+OK\r\n';
    }
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => this.server?.close(resolve) ?? resolve(undefined));
  }
}

describe('limits per client address with Redis', () => {
  const redis = new RedisStandIn();
  let port: number;
  const open: { app: FastifyInstance; limiter: RateLimiterLike }[] = [];

  beforeEach(async () => {
    redis.sets.clear();
    redis.isStuck = false;
    port = await redis.listen();
  });

  afterEach(async () => {
    for (const { app, limiter } of open.splice(0)) {
      await app.close();
      await limiter.stop();
    }
    await redis.close();
  });

  /** A gateway as far as the limits go. */
  function gateway(): FastifyInstance {
    const limiter = createRateLimiter({
      rateLimiting: {
        defaultWindowMs: 60_000,
        defaultMaxRequests: 100,
        redisUrl: `redis://127.0.0.1:${port}`,
      },
    } as SecurityConfig);
    const app = Fastify();
    app.addHook('onRequest', createRateLimitHook(limiter));
    app.post('/api/v1/auth/login', async () => 'login');
    open.push({ app, limiter });
    return app;
  }

  const login = async (app: FastifyInstance): Promise<number> =>
    (await app.inject({ method: 'POST', url: '/api/v1/auth/login' })).statusCode;

  const isConnected = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 200));

  it('applies them, over all gateways together', async () => {
    const [a, b] = [gateway(), gateway()];
    await isConnected();

    const answers = [];
    for (let i = 0; i < 6; i++) answers.push(await login(i % 2 ? a : b));

    expect(answers).toEqual([200, 200, 200, 200, 200, 429]);
    expect([...redis.sets.keys()]).toEqual(['secureyeoman:rl:global_auth:ip:127.0.0.1']);
  });

  it('goes on limiting while Redis is away, and shares the counters when it is back', async () => {
    const app = gateway();
    await isConnected();
    await redis.close();

    const answers = [];
    for (let i = 0; i < 6; i++) answers.push(await login(app));
    expect(answers).toEqual([200, 200, 200, 200, 200, 429]);

    await redis.listen(port);
    await isConnected();
    expect(await login(app)).toBe(200);
    expect(redis.sets.size).toBe(1);
  });

  it('does not keep requests waiting for a Redis that does not answer', async () => {
    const app = gateway();
    await isConnected();
    redis.isStuck = true;

    const started = Date.now();
    expect(await login(app)).toBe(200);
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
