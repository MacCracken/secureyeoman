/**
 * IntegrationManager — Manages platform integration lifecycle.
 *
 * Handles registration, start/stop, health tracking, auto-reconnect,
 * per-platform rate limiting, and config CRUD for all platform adapters.
 */

import type {
  IntegrationConfig,
  IntegrationCreate,
  IntegrationUpdate,
  Platform,
} from '@secureyeoman/shared';
import type { IntegrationStorage } from './storage.js';
import type {
  Integration,
  IntegrationDeps,
  IntegrationRegistryEntry,
  PlatformRateLimit,
} from './types.js';
import { DEFAULT_RATE_LIMITS, MAX_TEXT_LENGTH } from './types.js';
import type { PluginLoader, LoadedPlugin } from './plugin-loader.js';
import type { OutboundWebhookDispatcher } from './outbound-webhook-dispatcher.js';
import type { SecureLogger } from '../logging/logger.js';
import type { CircuitBreakerRegistry } from '../resilience/circuit-breaker.js';
import { errorToString } from '../utils/errors.js';
import { splitText } from '../utils/split-text.js';
import type { z } from 'zod';

export interface SendOptions {
  /** How long the message may wait for the platform's rate limit; at once by default. */
  waitMs?: number;
  /** The personality that wrote the text, for the group chat view. */
  personalityId?: string;
}

/** How long the further parts of a long text wait for the rate limit. */
const PART_WAIT_MS = 60_000;

export interface IntegrationManagerDeps {
  logger: SecureLogger;
  onMessage: IntegrationDeps['onMessage'];
  multimodalManager?: IntegrationDeps['multimodalManager'];
  oauthTokenService?: IntegrationDeps['oauthTokenService'];
  /** Circuit breaker registry for fail-fast on unhealthy integrations. */
  circuitBreakerRegistry?: CircuitBreakerRegistry;
}

export interface AutoReconnectConfig {
  /** Health check interval in ms (default 30s) */
  healthCheckIntervalMs?: number;
  /** Max reconnect retries before giving up (default 5) */
  maxRetries?: number;
  /** Base delay for exponential backoff in ms (default 1000) */
  baseDelayMs?: number;
}

interface ReconnectState {
  retryCount: number;
  nextRetryAt: number;
}

interface RateLimitBucket {
  tokens: number;
  lastRefill: number;
  maxPerSecond: number;
}

export class IntegrationManager {
  private readonly storage: IntegrationStorage;
  private readonly deps: IntegrationManagerDeps;
  private readonly registry = new Map<string, IntegrationRegistryEntry>();
  private readonly factories = new Map<Platform, () => Integration | Promise<Integration>>();
  private readonly configSchemas = new Map<Platform, z.ZodType>();

  // Auto-reconnect
  private healthCheckTimer: ReturnType<typeof setInterval> | null = null;
  private readonly reconnectState = new Map<string, ReconnectState>();
  private readonly autoReconnect: Required<AutoReconnectConfig>;

  // Rate limiting — bounded to prevent unbounded growth under DoS
  private static readonly MAX_RATE_BUCKETS = 1_000;
  private static readonly MAX_RECONNECT_ENTRIES = 1_000;
  private readonly rateBuckets = new Map<string, RateLimitBucket>();

  // Track integrations currently in the process of starting to prevent TOCTOU races
  private readonly starting = new Set<string>();

  // Plugin loader (optional — enables listing dynamically loaded external plugins)
  private pluginLoader: PluginLoader | null = null;

  // Outbound webhook dispatcher (optional — fires integration lifecycle events)
  private outboundWebhookDispatcher: OutboundWebhookDispatcher | null = null;

  constructor(
    storage: IntegrationStorage,
    deps: IntegrationManagerDeps,
    reconnectConfig?: AutoReconnectConfig
  ) {
    this.storage = storage;
    this.deps = deps;
    this.autoReconnect = {
      healthCheckIntervalMs: reconnectConfig?.healthCheckIntervalMs ?? 30_000,
      maxRetries: reconnectConfig?.maxRetries ?? 5,
      baseDelayMs: reconnectConfig?.baseDelayMs ?? 1000,
    };
  }

  /** Inject multimodalManager after construction (avoids init-order issues). */
  setMultimodalManager(mm: IntegrationDeps['multimodalManager']): void {
    this.deps.multimodalManager = mm;
  }

  /** Inject oauthTokenService after construction (avoids init-order issues). */
  setOAuthTokenService(svc: IntegrationDeps['oauthTokenService']): void {
    this.deps.oauthTokenService = svc;
  }

  /** Inject outbound webhook dispatcher after construction (avoids init-order issues). */
  setOutboundWebhookDispatcher(dispatcher: OutboundWebhookDispatcher | null): void {
    this.outboundWebhookDispatcher = dispatcher;
  }

  /** List all stored OAuth tokens (provider accounts). Returns [] when service not configured. */
  async getOAuthTokens(): Promise<{ id: string; provider: string; email: string }[]> {
    const svc = this.deps.oauthTokenService;
    if (!svc) return [];
    const tokens = await svc.listTokens();
    return tokens.map((t) => ({ id: t.id, provider: t.provider, email: t.email }));
  }

  // ── Factory Registration ─────────────────────────────────

  registerPlatform(
    platform: Platform,
    factory: () => Integration | Promise<Integration>,
    configSchema?: z.ZodType
  ): void {
    this.factories.set(platform, factory);
    if (configSchema) {
      this.configSchemas.set(platform, configSchema);
    }
    this.deps.logger.info(`Registered integration platform: ${platform}`);
  }

  getAvailablePlatforms(): Platform[] {
    return [...this.factories.keys()];
  }

  /** Attach a PluginLoader so getLoadedPlugins() can report external plugins. */
  setPluginLoader(loader: PluginLoader): void {
    this.pluginLoader = loader;
  }

  /** Return metadata for all externally loaded plugins (empty if no loader set). */
  getLoadedPlugins(): LoadedPlugin[] {
    return this.pluginLoader?.getPlugins() ?? [];
  }

  /**
   * Load an external plugin at runtime from an absolute file path.
   * The path must reside within the configured plugin directory.
   * After loading, the platform factory is registered so new integrations
   * of that platform can be created immediately.
   */
  async loadPlugin(modulePath: string): Promise<LoadedPlugin> {
    if (!this.pluginLoader) {
      throw new Error('No plugin loader configured');
    }
    const plugin = await this.pluginLoader.loadPlugin(modulePath);
    this.registerPlatform(plugin.platform, plugin.factory, plugin.configSchema);
    this.deps.logger.info(`Runtime plugin loaded: ${plugin.platform} from ${modulePath}`);
    return plugin;
  }

  // ── Config CRUD ──────────────────────────────────────────

  async createIntegration(data: IntegrationCreate): Promise<IntegrationConfig> {
    if (!this.factories.has(data.platform)) {
      throw new Error(`Platform "${data.platform}" is not registered`);
    }

    // Validate platform-specific config if schema is registered
    const schema = this.configSchemas.get(data.platform);
    if (schema && data.config) {
      const result = schema.safeParse(data.config);
      if (!result.success) {
        const errors = result.error.issues
          .map((e) => `${e.path.join('.')}: ${e.message}`)
          .join('; ');
        throw new Error(`Invalid config for platform "${data.platform}": ${errors}`);
      }
    }

    return await this.storage.createIntegration(data);
  }

  async getIntegration(id: string): Promise<IntegrationConfig | null> {
    return await this.storage.getIntegration(id);
  }

  async listIntegrations(filter?: {
    platform?: Platform;
    enabled?: boolean;
  }): Promise<IntegrationConfig[]> {
    return await this.storage.listIntegrations(filter);
  }

  async updateIntegration(id: string, data: IntegrationUpdate): Promise<IntegrationConfig | null> {
    return await this.storage.updateIntegration(id, data);
  }

  async deleteIntegration(id: string): Promise<boolean> {
    // Stop if running
    const entry = this.registry.get(id);
    if (entry) {
      void this.stopIntegration(id);
    }
    return await this.storage.deleteIntegration(id);
  }

  // ── Lifecycle ────────────────────────────────────────────

  async startIntegration(id: string): Promise<void> {
    const config = await this.storage.getIntegration(id);
    if (!config) throw new Error(`Integration ${id} not found`);
    if (!config.enabled) throw new Error(`Integration ${id} is disabled`);

    // Already running or starting?
    if (this.registry.has(id) || this.starting.has(id)) {
      this.deps.logger.warn(`Integration ${id} is already running or starting`);
      return;
    }

    const factory = this.factories.get(config.platform);
    if (!factory) throw new Error(`No adapter registered for platform "${config.platform}"`);

    this.starting.add(id);
    let integration: Integration;
    try {
      integration = await factory();
    } catch (err) {
      this.starting.delete(id);
      throw err;
    }
    const entry: IntegrationRegistryEntry = {
      integration,
      config,
      healthy: false,
    };

    try {
      await integration.init(config, {
        logger: this.deps.logger.child({ integration: id, platform: config.platform }),
        onMessage: this.deps.onMessage,
        multimodalManager: this.deps.multimodalManager,
        oauthTokenService: this.deps.oauthTokenService,
      });

      await integration.start();

      entry.healthy = true;
      entry.startedAt = Date.now();
      this.registry.set(id, entry);
      this.starting.delete(id);
      await this.storage.updateStatus(id, 'connected');
      this.reconnectState.delete(id);
      this.deps.circuitBreakerRegistry?.get(`integration:${id}`)?.reset();

      this.deps.logger.info(`Integration started: ${config.displayName} (${config.platform})`);

      this.outboundWebhookDispatcher?.dispatch('integration.started', {
        integrationId: id,
        platform: config.platform,
        displayName: config.displayName,
      });
    } catch (err) {
      this.starting.delete(id);
      const message = errorToString(err);
      await this.storage.updateStatus(id, 'error', message);
      this.deps.logger.error(`Failed to start integration ${id}: ${message}`);

      this.outboundWebhookDispatcher?.dispatch('integration.error', {
        integrationId: id,
        platform: config.platform,
        displayName: config.displayName,
        error: message,
      });
      throw err;
    }
  }

  async stopIntegration(id: string): Promise<void> {
    const entry = this.registry.get(id);
    if (!entry) {
      // Nothing runs between two reconnect attempts; what has to stop is the next attempt
      if (this.reconnectState.delete(id)) await this.storage.updateStatus(id, 'disconnected');
      return;
    }

    try {
      await entry.integration.stop();
    } catch (err) {
      this.deps.logger.error(`Error stopping integration ${id}: ${errorToString(err)}`);
    }

    const stoppedConfig = entry.config;
    this.registry.delete(id);
    this.reconnectState.delete(id);
    this.rateBuckets.delete(id);
    await this.storage.updateStatus(id, 'disconnected');
    this.deps.logger.info(`Integration stopped: ${id}`);

    this.outboundWebhookDispatcher?.dispatch('integration.stopped', {
      integrationId: id,
      platform: stoppedConfig.platform,
      displayName: stoppedConfig.displayName,
    });
  }

  async startAll(): Promise<void> {
    const enabled = await this.storage.listIntegrations({ enabled: true });
    for (const config of enabled) {
      try {
        await this.startIntegration(config.id);
      } catch (err) {
        this.deps.logger.error(
          `Failed to auto-start integration ${config.id}: ${errorToString(err)}`
        );
        // The network is often not there yet when the machine starts; the health check tries again
        this.reconnectState.set(config.id, { retryCount: 0, nextRetryAt: 0 });
      }
    }
  }

  async stopAll(): Promise<void> {
    const ids = [...this.registry.keys()];
    for (const id of ids) {
      await this.stopIntegration(id);
    }
  }

  /**
   * Reload an integration at runtime without restarting the server.
   * Stops the adapter (if running), picks up the latest config from the
   * database, and starts a fresh adapter instance.
   *
   * Useful after updating integration credentials or configuration via the
   * PUT /api/v1/integrations/:id endpoint — call reload to apply changes
   * immediately.
   */
  async reloadIntegration(id: string): Promise<void> {
    const config = await this.storage.getIntegration(id);
    if (!config) throw new Error(`Integration ${id} not found`);

    if (this.registry.has(id)) {
      this.deps.logger.info(`Reloading integration: ${id} — stopping current instance`);
      await this.stopIntegration(id);
    }

    this.deps.logger.info(`Reloading integration: ${id} — starting fresh instance`);
    await this.startIntegration(id);
  }

  // ── Health + Auto-Reconnect ───────────────────────────────

  isRunning(id: string): boolean {
    return this.registry.has(id);
  }

  isHealthy(id: string): boolean {
    const entry = this.registry.get(id);
    return entry?.integration.isHealthy() ?? false;
  }

  getRunningCount(): number {
    return this.registry.size;
  }

  /** Get the running adapter instance for an integration (or null). */
  getAdapter(id: string): Integration | null {
    return this.registry.get(id)?.integration ?? null;
  }

  /** Return all running Integration instances whose config.platform matches the given platform. */
  getAdaptersByPlatform(platform: string): Integration[] {
    const result: Integration[] = [];
    for (const entry of this.registry.values()) {
      if (entry.config.platform === platform) {
        result.push(entry.integration);
      }
    }
    return result;
  }

  startHealthChecks(): void {
    if (this.healthCheckTimer) return;
    this.healthCheckTimer = setInterval(
      () =>
        // An unhandled rejection, such as a database that is away, would end the process
        void this.runHealthChecks().catch((err: unknown) => {
          this.deps.logger.error(`Integration health check failed: ${errorToString(err)}`);
        }),
      this.autoReconnect.healthCheckIntervalMs
    );
    if (this.healthCheckTimer.unref) {
      this.healthCheckTimer.unref();
    }
  }

  stopHealthChecks(): void {
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
      this.healthCheckTimer = null;
    }
  }

  /** Runs a single health check cycle. Public for testing. */
  async runHealthChecks(): Promise<void> {
    // Integrations whose last reconnect failed are no longer registered, and still wait for the next
    const waiting = [...this.reconnectState.keys()].filter(
      (id) => !this.registry.has(id) && !this.starting.has(id)
    );
    for (const id of waiting) await this.attemptReconnect(id);

    for (const [id, entry] of this.registry) {
      const healthy = entry.integration.isHealthy();
      entry.healthy = healthy;

      if (!healthy) {
        this.deps.logger.warn(`Integration ${id} unhealthy, attempting reconnect`);
        await this.attemptReconnect(id, entry);
      }
    }
  }

  private async attemptReconnect(id: string, entry?: IntegrationRegistryEntry): Promise<void> {
    let state = this.reconnectState.get(id);
    if (!state) {
      // Evict oldest entry if at capacity
      if (this.reconnectState.size >= IntegrationManager.MAX_RECONNECT_ENTRIES) {
        const oldest = this.reconnectState.keys().next().value;
        if (oldest !== undefined) this.reconnectState.delete(oldest);
      }
      state = { retryCount: 0, nextRetryAt: 0 };
      this.reconnectState.set(id, state);
    }

    if (state.retryCount >= this.autoReconnect.maxRetries) {
      this.deps.logger.error(
        `Integration ${id} exceeded max reconnect retries (${this.autoReconnect.maxRetries}), setting error status`
      );
      this.registry.delete(id);
      await this.storage.updateStatus(id, 'error', 'Max reconnect retries exceeded');
      this.reconnectState.delete(id);
      return;
    }

    const now = Date.now();
    if (now < state.nextRetryAt) {
      return; // Not yet time for next retry
    }

    state.retryCount++;
    const delay = this.autoReconnect.baseDelayMs * Math.pow(2, state.retryCount - 1);
    state.nextRetryAt = now + delay;

    try {
      await entry?.integration.stop();
    } catch {
      // Ignore stop errors during reconnect
    }

    this.registry.delete(id);

    try {
      const config = await this.storage.getIntegration(id);
      if (!config?.enabled) {
        // Deleted or switched off in the meantime
        this.reconnectState.delete(id);
        return;
      }
      await this.startIntegration(id);
      this.deps.logger.info(`Integration ${id} reconnected after ${state.retryCount} attempt(s)`);
      this.reconnectState.delete(id);
    } catch (err) {
      this.deps.logger.warn(
        `Integration ${id} reconnect attempt ${state.retryCount} failed: ${errorToString(err)}`
      );
    }
  }

  // ── Rate Limiting ─────────────────────────────────────────

  private getRateLimit(entry: IntegrationRegistryEntry): PlatformRateLimit {
    return (
      entry.integration.platformRateLimit ??
      DEFAULT_RATE_LIMITS[entry.config.platform] ?? { maxPerSecond: 30 }
    );
  }

  private checkRateLimit(integrationId: string, entry: IntegrationRegistryEntry): boolean {
    const limit = this.getRateLimit(entry);
    const now = Date.now();
    let bucket = this.rateBuckets.get(integrationId);

    if (!bucket) {
      // Evict oldest bucket if at capacity
      if (this.rateBuckets.size >= IntegrationManager.MAX_RATE_BUCKETS) {
        const oldest = this.rateBuckets.keys().next().value;
        if (oldest !== undefined) this.rateBuckets.delete(oldest);
      }
      const capacity = Math.max(1, limit.maxPerSecond);
      bucket = { tokens: capacity, lastRefill: now, maxPerSecond: limit.maxPerSecond };
      this.rateBuckets.set(integrationId, bucket);
    }

    // Refill tokens based on elapsed time
    const elapsed = (now - bucket.lastRefill) / 1000;
    // A platform with less than one message per second still has to reach a whole token
    bucket.tokens = Math.min(
      Math.max(1, bucket.maxPerSecond),
      bucket.tokens + elapsed * bucket.maxPerSecond
    );
    bucket.lastRefill = now;

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return true;
    }
    return false;
  }

  private async waitForRateLimit(
    integrationId: string,
    entry: IntegrationRegistryEntry,
    waitMs: number
  ): Promise<void> {
    const giveUpAt = Date.now() + waitMs;
    while (!this.checkRateLimit(integrationId, entry)) {
      if (Date.now() >= giveUpAt) {
        throw new Error(
          `Rate limit exceeded for integration ${integrationId} (${entry.config.platform})`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  // ── Send Message ─────────────────────────────────────────

  async sendMessage(
    integrationId: string,
    chatId: string,
    text: string,
    metadata?: Record<string, unknown>,
    options: SendOptions = {}
  ): Promise<string> {
    const entry = this.registry.get(integrationId);
    if (!entry) throw new Error(`Integration ${integrationId} is not running`);

    const breaker = this.deps.circuitBreakerRegistry?.get(`integration:${integrationId}`, {
      failureThreshold: 5,
      resetTimeoutMs: 60_000,
    });

    // Platforms refuse a text that is too long; people get it in several messages then
    let platformMessageId = '';
    let sent = 0;
    const parts = splitText(text, MAX_TEXT_LENGTH[entry.config.platform]);
    for (const part of parts) {
      try {
        const waitMs = sent === 0 ? (options.waitMs ?? 0) : PART_WAIT_MS;
        await this.waitForRateLimit(integrationId, entry, waitMs);
        // Sound and buttons belong to the whole text, so they go out once
        const partMetadata =
          sent === 0 ? metadata : { ...metadata, audioBase64: undefined, replyMarkup: undefined };
        const sendFn = () => entry.integration.sendMessage(chatId, part, partMetadata);
        const id = breaker ? await breaker.execute(sendFn) : await sendFn();
        if (sent === 0) platformMessageId = id;
        sent++;
      } catch (err) {
        if (sent === 0) throw err;
        // The reader has the beginning: it goes on record, and sending all again would repeat it
        this.deps.logger.error(
          `Sent ${sent} of ${parts.length} parts of a message through ${integrationId}: ${errorToString(err)}`
        );
        break;
      }
    }
    if (sent < parts.length) text = parts.slice(0, sent).join('\n');

    const outboundTimestamp = Date.now();
    await this.storage.storeMessage({
      integrationId,
      platform: entry.config.platform,
      direction: 'outbound',
      senderId: 'agent',
      senderName: 'FRIDAY',
      chatId,
      text,
      attachments: [],
      // The sound was made from the text and would fill the table
      metadata: { ...metadata, audioBase64: undefined },
      platformMessageId,
      timestamp: outboundTimestamp,
      personalityId: options.personalityId,
    });

    this.outboundWebhookDispatcher?.dispatch('message.outbound', {
      integrationId,
      platform: entry.config.platform,
      chatId,
      text,
      platformMessageId,
      timestamp: outboundTimestamp,
    });

    return platformMessageId;
  }

  // ── Cleanup ──────────────────────────────────────────────

  async close(): Promise<void> {
    this.stopHealthChecks();
    await this.stopAll();
    this.reconnectState.clear();
    this.rateBuckets.clear();
    this.storage.close();
  }
}
