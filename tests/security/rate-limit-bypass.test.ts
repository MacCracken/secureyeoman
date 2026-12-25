/**
 * Rate Limit Bypass Tests
 *
 * Verifies rate limiting enforcement, IP spoofing resistance,
 * and concurrent request handling.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  createTestStack,
  createTestGateway,
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
  type TestStack,
} from './helpers.js';

let stack: TestStack;
let app: FastifyInstance;

beforeAll(async () => {
  await setupTestDb();
  await truncateAllTables();
  stack = await createTestStack();
  await stack.auditChain.initialize();
  app = await createTestGateway(stack);
});

afterAll(async () => {
  await app.close();
  stack.cleanup();
  await teardownTestDb();
});

describe('Rate Limit Enforcement', () => {
  it('should enforce login rate limits after multiple failures', async () => {
    const results: number[] = [];

    // Rapid failed login attempts
    for (let i = 0; i < 10; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { password: 'wrong-password' },
      });
      results.push(res.statusCode);
    }

    // Five attempts per window, each counted once
    expect(results).toEqual([401, 401, 401, 401, 401, 429, 429, 429, 429, 429]);
  });

  it('should not bypass rate limits with X-Forwarded-For', async () => {
    const results: number[] = [];

    for (let i = 0; i < 10; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: {
          'X-Forwarded-For': `192.168.1.${i}`,
        },
        payload: { password: 'wrong-password' },
      });
      results.push(res.statusCode);
    }

    // The real IP is over the limit since the test above; a spoofed one must not start afresh
    expect(results).toEqual(Array(10).fill(429));
  });

  it('should not bypass rate limits with X-Real-IP', async () => {
    const results: number[] = [];

    for (let i = 0; i < 10; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: {
          'X-Real-IP': `10.0.0.${i}`,
        },
        payload: { password: 'wrong-password' },
      });
      results.push(res.statusCode);
    }

    expect(results).toEqual(Array(10).fill(429));
  });

  it('should handle concurrent requests without race conditions', async () => {
    const promises = Array.from({ length: 20 }, () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { password: 'wrong-password' },
      })
    );

    const results = await Promise.all(promises);
    const statuses = results.map((r) => r.statusCode);

    // All should be handled (no 500s)
    const serverErrors = statuses.filter((s) => s >= 500);
    expect(serverErrors).toHaveLength(0);
  });

  it('should return appropriate rate limit headers', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { password: 'wrong-password' },
    });
    expect(res.statusCode).toBe(429);
    // Seconds until the 15 minute window has passed
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(900);
  });
});
