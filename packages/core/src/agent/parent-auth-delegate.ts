/**
 * Parent Auth Delegate — Validates tokens against a parent SY instance.
 *
 * Agent mode delegates authentication to its parent SY instance: a session token
 * or an API key of the parent is one for the agent too. Valid results are cached
 * locally with a 5-minute TTL to avoid per-request latency.
 */

import { authHeaders } from '../cli/utils.js';
import type { SecureLogger } from '../logging/logger.js';

export interface ParentAuthDelegateConfig {
  /** Parent SY instance URL (e.g. http://parent:18789) */
  parentUrl: string;
  /** The agent's own API key or session token at the parent */
  registrationToken?: string;
  /** Cache TTL in milliseconds. Default: 300_000 (5 min) */
  cacheTtlMs?: number;
  /** Max cached entries before LRU eviction. Default: 500 */
  maxCacheSize?: number;
  /** Timeout for parent validation requests in ms. Default: 5_000 */
  timeoutMs?: number;
}

export interface ValidatedIdentity {
  userId: string;
  role: string;
  /** Scope of the token, as `resource:action,action`; empty when it has all of the role */
  permissions: string[];
}

interface CacheEntry {
  identity: ValidatedIdentity;
  cachedAt: number;
}

const DEFAULT_TTL_MS = 300_000; // 5 minutes
const DEFAULT_MAX_CACHE = 500;
const DEFAULT_TIMEOUT_MS = 5_000;

export class ParentAuthDelegate {
  private readonly parentUrl: string;
  private readonly registrationToken?: string;
  private readonly cacheTtlMs: number;
  private readonly maxCacheSize: number;
  private readonly timeoutMs: number;
  private readonly logger?: SecureLogger;

  /** Whether the parent has `/auth/me`, as far as known */
  private parentTellsMe = true;

  /** Token → validated identity cache */
  private readonly cache = new Map<string, CacheEntry>();

  constructor(config: ParentAuthDelegateConfig, logger?: SecureLogger) {
    this.parentUrl = config.parentUrl.replace(/\/$/, '');
    this.registrationToken = config.registrationToken;
    this.cacheTtlMs = config.cacheTtlMs ?? DEFAULT_TTL_MS;
    this.maxCacheSize = config.maxCacheSize ?? DEFAULT_MAX_CACHE;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.logger = logger?.child({ component: 'parent-auth-delegate' });
  }

  /**
   * Validate a bearer token against the parent SY instance.
   * Returns the validated identity or null if invalid/expired.
   * Throws when the parent gives no verdict.
   */
  async validateToken(token: string): Promise<ValidatedIdentity | null> {
    // Check cache first
    const cached = this.cache.get(token);
    if (cached) {
      if (Date.now() - cached.cachedAt < this.cacheTtlMs) {
        return cached.identity;
      }
      // Expired — remove
      this.cache.delete(token);
    }

    const data = await this.askParent(token);
    if (!data?.userId) return null;

    const identity: ValidatedIdentity = {
      userId: data.userId,
      role: data.role ?? 'role_viewer',
      permissions: data.permissions ?? [],
    };
    this.cacheIdentity(token, identity);
    this.logger?.debug(
      { userId: identity.userId, role: identity.role },
      'Token validated via parent'
    );
    return identity;
  }

  /** Whose token this is, or null when the parent does not accept it. */
  private async askParent(token: string): Promise<Partial<ValidatedIdentity> | null> {
    // sy-core tells everyone who they are.
    if (this.parentTellsMe) {
      const me = await fetch(`${this.parentUrl}/api/v1/auth/me`, {
        headers: authHeaders(token),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (me.ok) return (await me.json()) as Partial<ValidatedIdentity>;
      if (me.status === 401) return null;
      // The TypeScript gateway has no such route: 404, or 403 for a user of few permissions.
      if (me.status !== 404 && me.status !== 403) {
        throw new Error(`the parent answered ${me.status}`);
      }
      // Not asked again, as it takes few requests a minute for its auth routes.
      this.parentTellsMe = false;
    }

    // It checks a token for those who may read auth.
    const verify = await fetch(`${this.parentUrl}/api/v1/auth/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders(this.registrationToken ?? token),
      },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (verify.status === 401 || verify.status === 403) {
      // An operator may do this at the gateway but not at sy-core, which may have taken its place.
      this.parentTellsMe = true;
      throw new Error(
        'the parent checks no tokens for this agent. ' +
          'Set SECUREYEOMAN_AGENT_TOKEN to an API key with the operator role'
      );
    }
    if (!verify.ok) throw new Error(`the parent answered ${verify.status}`);
    const answer = (await verify.json()) as Partial<ValidatedIdentity> & { valid?: boolean };
    return answer.valid ? answer : null;
  }

  /** Invalidate a cached token (e.g. on logout or error) */
  invalidate(token: string): void {
    this.cache.delete(token);
  }

  /** Clear all cached tokens */
  clearCache(): void {
    this.cache.clear();
  }

  /** Number of currently cached tokens */
  get cacheSize(): number {
    return this.cache.size;
  }

  private cacheIdentity(token: string, identity: ValidatedIdentity): void {
    // Simple LRU eviction: delete oldest entry when at capacity
    if (this.cache.size >= this.maxCacheSize) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
      }
    }
    this.cache.set(token, { identity, cachedAt: Date.now() });
  }
}
