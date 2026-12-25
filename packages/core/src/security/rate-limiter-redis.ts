/**
 * Redis-backed Rate Limiter for SecureYeoman
 *
 * Uses sorted-set sliding windows for accurate, distributed rate limiting.
 * Each request is stored as a member scored by its timestamp; expired
 * members are trimmed before counting.
 *
 * Compatible interface with the in-memory RateLimiter so the factory
 * function can return either implementation.
 *
 * While Redis cannot be reached, requests are counted in the memory of this process
 * instead: without any limit, passwords could be guessed as fast as anybody likes.
 */

import { Redis as RedisClient } from 'ioredis';
import { randomBytes } from 'node:crypto';
import { getLogger, createNoopLogger, type SecureLogger } from '../logging/logger.js';
import { errorToString } from '../utils/errors.js';
import type { SecurityConfig } from '@secureyeoman/shared';
import type { RateLimiter, RateLimitResult, RateLimitRule } from './rate-limiter.js';

/** How long a request waits for an answer of Redis before it is counted in memory. */
const COMMAND_TIMEOUT_MS = 1_000;

export class RedisRateLimiter {
  private readonly redis: RedisClient;
  private readonly prefix: string;
  private readonly rules = new Map<string, RateLimitRule>();
  private readonly defaultRule: RateLimitRule;
  private readonly fallback: RateLimiter;
  private logger: SecureLogger | null = null;
  private isReachable = true;

  private totalHits = 0;
  private totalChecks = 0;

  constructor(
    config: SecurityConfig['rateLimiting'],
    redisUrl: string,
    redisPrefix: string,
    fallback: RateLimiter
  ) {
    this.redis = new RedisClient(redisUrl, {
      // Every API request asks: none may wait for Redis to come back
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      commandTimeout: COMMAND_TIMEOUT_MS,
      lazyConnect: true,
    });
    this.prefix = redisPrefix;
    this.fallback = fallback;

    this.defaultRule = {
      name: 'default',
      windowMs: config.defaultWindowMs,
      maxRequests: config.defaultMaxRequests,
      keyType: 'global',
      onExceed: 'reject',
    };

    // ioredis goes on trying to connect, and reports each failure here
    this.redis.on('error', (err: Error) => {
      this.setReachable(false, err.message);
    });
    this.redis.on('ready', () => {
      this.setReachable(true);
    });
    void this.redis.connect().catch((err: unknown) => {
      this.setReachable(false, errorToString(err));
    });
  }

  /** Logs when Redis goes away and when it is back, not each request in between. */
  private setReachable(isReachable: boolean, error?: string): void {
    if (this.isReachable === isReachable) return;
    this.isReachable = isReachable;
    if (isReachable) this.getLogger().info('Redis is reachable again; rate limits are shared');
    else {
      this.getLogger().error(
        { error },
        'Redis for rate limiting cannot be reached; this process counts on its own until it can'
      );
    }
  }

  private getLogger(): SecureLogger {
    if (!this.logger) {
      try {
        this.logger = getLogger().child({ component: 'RedisRateLimiter' });
      } catch {
        return createNoopLogger();
      }
    }
    return this.logger;
  }

  addRule(rule: RateLimitRule): void {
    this.rules.set(rule.name, rule);
    this.fallback.addRule(rule);
    this.getLogger().debug({ ruleName: rule.name }, 'Rate limit rule added');
  }

  removeRule(name: string): boolean {
    this.fallback.removeRule(name);
    return this.rules.delete(name);
  }

  /**
   * Check if a request is allowed under rate limits.
   * Uses a Redis sorted set with MULTI/EXEC pipeline.
   */
  async check(
    ruleName: string,
    key: string,
    context?: { userId?: string; ipAddress?: string }
  ): Promise<RateLimitResult> {
    const rule = this.rules.get(ruleName) ?? this.defaultRule;
    const redisKey = `${this.prefix}:${rule.name}:${rule.keyType}:${key}`;
    const now = Date.now();
    const windowStart = now - rule.windowMs;
    const member = `${now}:${randomBytes(4).toString('hex')}`;

    this.totalChecks++;

    try {
      const pipeline = this.redis.multi();
      // Remove expired entries
      pipeline.zremrangebyscore(redisKey, '-inf', String(windowStart));
      // Add the current request
      pipeline.zadd(redisKey, String(now), member);
      // Count entries in the window
      pipeline.zcard(redisKey);
      // Set key expiry to window duration (auto-cleanup)
      pipeline.expire(redisKey, Math.ceil(rule.windowMs / 1000));

      const results = await pipeline.exec();
      const [, added, counted] = results ?? [];
      const failed = added?.[0] ?? counted?.[0];
      if (failed) throw failed;
      const count = counted?.[1];
      if (typeof count !== 'number') throw new Error('Redis did not count the request');
      this.setReachable(true);

      const remaining = Math.max(0, rule.maxRequests - count);
      const resetAt = now + rule.windowMs;

      if (count <= rule.maxRequests) {
        return { allowed: true, remaining: remaining, resetAt };
      }

      // Over limit — remove the member we just added
      this.totalHits++;
      await this.redis.zrem(redisKey, member);

      const retryAfter = Math.ceil(rule.windowMs / 1000);

      this.getLogger().warn(
        {
          rule: rule.name,
          key: rule.keyType === 'ip' ? key : '[redacted]',
          keyType: rule.keyType,
          windowMs: rule.windowMs,
          maxRequests: rule.maxRequests,
          currentCount: count,
          userId: context?.userId,
          ipAddress: context?.ipAddress,
        },
        'Rate limit exceeded'
      );

      if (rule.onExceed === 'log_only') {
        return { allowed: true, remaining: 0, resetAt };
      }

      return { allowed: false, remaining: 0, resetAt, retryAfter };
    } catch (err) {
      this.setReachable(false, errorToString(err));
      const result = this.fallback.check(ruleName, key, context);
      if (!result.allowed) this.totalHits++;
      return result;
    }
  }

  /**
   * Check multiple rules at once — returns the most restrictive result.
   */
  async checkMultiple(
    rules: { name: string; key: string }[],
    context?: { userId?: string; ipAddress?: string }
  ): Promise<RateLimitResult> {
    let mostRestrictive: RateLimitResult = {
      allowed: true,
      remaining: Infinity,
      resetAt: 0,
    };

    for (const { name, key } of rules) {
      const result = await this.check(name, key, context);
      if (!result.allowed) return result;
      if (result.remaining < mostRestrictive.remaining) {
        mostRestrictive = result;
      }
    }

    return mostRestrictive;
  }

  /**
   * Reset rate limit for a specific key.
   */
  async reset(ruleName: string, key: string): Promise<void> {
    const rule = this.rules.get(ruleName) ?? this.defaultRule;
    const redisKey = `${this.prefix}:${rule.name}:${rule.keyType}:${key}`;
    this.fallback.reset(ruleName, key);
    await this.redis.del(redisKey);
  }

  /**
   * Get current usage for a key.
   */
  async getUsage(
    ruleName: string,
    key: string
  ): Promise<{ count: number; limit: number; windowMs: number } | null> {
    const rule = this.rules.get(ruleName) ?? this.defaultRule;
    const redisKey = `${this.prefix}:${rule.name}:${rule.keyType}:${key}`;
    const now = Date.now();
    const windowStart = now - rule.windowMs;

    try {
      await this.redis.zremrangebyscore(redisKey, '-inf', String(windowStart));
      const count = await this.redis.zcard(redisKey);
      return { count, limit: rule.maxRequests, windowMs: rule.windowMs };
    } catch {
      return null;
    }
  }

  /**
   * Get statistics.
   */
  getStats(): {
    activeWindows: number;
    rules: number;
    totalHits: number;
    totalChecks: number;
  } {
    return {
      activeWindows: 0, // Not tracked locally for Redis
      rules: this.rules.size,
      totalHits: this.totalHits,
      totalChecks: this.totalChecks,
    };
  }

  /**
   * Disconnect from Redis.
   */
  async stop(): Promise<void> {
    this.fallback.stop();
    try {
      await this.redis.quit();
    } catch {
      // Ignore disconnect errors
    }
  }
}
