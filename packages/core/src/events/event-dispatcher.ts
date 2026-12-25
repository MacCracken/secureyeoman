/**
 * EventDispatcher — Core event bus backed by majra pub/sub.
 *
 * Events are published to majra's in-process pub/sub with MQTT-style
 * wildcard topic matching (`workflow.*`, `tool.#`). Webhook delivery
 * is registered as a majra subscriber, preserving HMAC signing and
 * exponential backoff retries.
 *
 * Topic format: event types use dot-delimited names (e.g. `tool.called`)
 * which map to `/`-delimited majra topics (e.g. `tool/called`).
 */

import { createHmac } from 'node:crypto';
import * as majra from '../native/majra.js';
import type { EventSubscriptionStore } from './event-subscription-store.js';
import type { EventPayload, EventSubscription, EventDelivery, PublishEvent } from './types.js';
import type { SecureLogger } from '../logging/logger.js';
import { errorToString } from '../utils/errors.js';
import { uuidv7 } from '../utils/crypto.js';
import { assertPublicUrl } from '../utils/ssrf-guard.js';

/** Requests to webhooks that run at a time. */
const MAX_CONCURRENT = 10;
/** Events that wait for their turn. A server that has more of them has other things to do. */
const MAX_WAITING = 1000;

export interface EventDispatcherDeps {
  store: EventSubscriptionStore;
  logger: SecureLogger;
}

/**
 * Convert dot-delimited event type to majra topic (slash-delimited).
 * e.g. `workflow.started` → `workflow/started`
 */
function toMajraTopic(eventType: string): string {
  return eventType.replace(/\./g, '/');
}

export class EventDispatcher {
  private readonly store: EventSubscriptionStore;
  private readonly logger: SecureLogger;
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private running = 0;
  private readonly turns: (() => void)[] = [];
  private waiting = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(deps: EventDispatcherDeps) {
    this.store = deps.store;
    this.logger = deps.logger;
  }

  /**
   * Report an event from the code in which it happens, which neither waits for the webhooks nor
   * fails with them. The events are looked up one after the other, so that many at once, as with
   * an import, leave the database to others.
   */
  readonly publish: PublishEvent = (type, data, tenantId = 'default') => {
    if (this.waiting >= MAX_WAITING) {
      this.logger.warn({ type }, 'EventDispatcher: too many events waiting, one was left out');
      return;
    }
    const event: EventPayload = { id: uuidv7(), type, timestamp: Date.now(), tenantId, data };
    this.waiting++;
    this.queue = this.queue.then(async () => {
      this.waiting--;
      for (const attempt of await this.createDeliveries(event)) void attempt();
    });
  };

  /**
   * Emit an event — publishes to majra pub/sub for internal fan-out
   * and delivers to webhook subscriptions.
   *
   * Majra handles wildcard pattern matching for internal subscribers
   * (e.g. `workflow.*`, `tool.#`). Webhook delivery always runs directly.
   */
  async emit(event: EventPayload): Promise<void> {
    // Publish to majra for internal subscribers (audit, logging, plugins)
    const topic = toMajraTopic(event.type);
    majra.publish(topic, event);

    // Webhook delivery always runs directly — not through majra
    await this.deliverWebhooks(event);
  }

  /**
   * Deliver an event to all matching webhook subscriptions.
   */
  private async deliverWebhooks(event: EventPayload): Promise<void> {
    await Promise.all((await this.createDeliveries(event)).map((attempt) => attempt()));
  }

  /** Put the event down for each subscription to it, and return the first attempts to deliver. */
  private async createDeliveries(event: EventPayload): Promise<(() => Promise<void>)[]> {
    let subscriptions: EventSubscription[];
    try {
      subscriptions = await this.store.getSubscriptionsForEvent(event.type, event.tenantId);
    } catch (err) {
      this.logger.error(
        {
          error: errorToString(err),
        },
        'EventDispatcher: failed to fetch subscriptions'
      );
      return [];
    }

    const attempts: (() => Promise<void>)[] = [];
    for (const sub of subscriptions) {
      try {
        attempts.push(await this.createDelivery(sub, event));
      } catch (err) {
        this.logger.error(
          {
            subscriptionId: sub.id,
            error: errorToString(err),
          },
          'EventDispatcher: delivery creation failed'
        );
      }
    }
    return attempts;
  }

  private async createDelivery(
    sub: EventSubscription,
    event: EventPayload
  ): Promise<() => Promise<void>> {
    const deliveryId = await this.store.createDelivery({
      subscriptionId: sub.id,
      eventType: event.type,
      payload: event,
      maxAttempts: 1 + (sub.retryPolicy.maxRetries ?? 3),
      tenantId: event.tenantId,
    });
    return async () => {
      try {
        await this.inTurn(() => this.attemptDelivery(deliveryId, sub, event));
      } catch (err) {
        this.logger.error(
          { deliveryId, error: errorToString(err) },
          'EventDispatcher: delivery failed'
        );
      }
    };
  }

  /** Deliver an event to one subscription, whether it is subscribed to such events or not. */
  async deliverTo(sub: EventSubscription, event: EventPayload): Promise<void> {
    await (
      await this.createDelivery(sub, event)
    )();
  }

  /** Run `work` as soon as fewer than MAX_CONCURRENT others run. */
  private async inTurn(work: () => Promise<void>): Promise<void> {
    if (this.running >= MAX_CONCURRENT) await new Promise<void>((go) => this.turns.push(go));
    else this.running++;
    try {
      await work();
    } finally {
      const next = this.turns.shift();
      if (next) next();
      else this.running--;
    }
  }

  /**
   * Process pending retries — claims the deliveries whose next attempt is due,
   * then re-attempts delivery.
   * Returns the count of processed retries.
   */
  async processRetries(): Promise<number> {
    const now = Date.now();
    let deliveries: EventDelivery[];
    try {
      deliveries = await this.store.claimPendingRetries(now);
    } catch (err) {
      this.logger.error(
        {
          error: errorToString(err),
        },
        'EventDispatcher: failed to fetch pending retries'
      );
      return 0;
    }

    let count = 0;
    const retry = async (delivery: EventDelivery) => {
      try {
        const sub = await this.store.getSubscription(delivery.subscriptionId);
        if (!sub?.enabled) {
          await this.store.updateDelivery(delivery.id, {
            status: 'failed',
            error: 'Subscription disabled or deleted',
          });
          count++;
          return;
        }

        await this.attemptDelivery(delivery.id, sub, delivery.payload);
        count++;
      } catch (err) {
        this.logger.error(
          {
            deliveryId: delivery.id,
            error: errorToString(err),
          },
          'EventDispatcher: retry processing failed'
        );
      }
    };
    await Promise.all(deliveries.map((delivery) => this.inTurn(() => retry(delivery))));

    return count;
  }

  /**
   * Start the retry processing timer.
   */
  start(intervalMs = 30_000): void {
    if (this.retryTimer) return;

    this.retryTimer = setInterval(() => {
      void this.processRetries();
    }, intervalMs);
    this.retryTimer.unref();
    this.logger.info({ intervalMs }, 'EventDispatcher: retry processor started');
  }

  /** Stop the retry processing timer. */
  stop(): void {
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
      this.logger.info('EventDispatcher: retry processor stopped');
    }
  }

  // ── Internal ──────────────────────────────────────────────

  private async attemptDelivery(
    deliveryId: string,
    sub: EventSubscription,
    event: EventPayload
  ): Promise<void> {
    const body = JSON.stringify(event);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Event-Type': event.type,
      'X-Delivery-Id': deliveryId,
      ...sub.headers,
    };

    if (sub.secret) {
      headers['X-Signature'] = createHmac('sha256', sub.secret).update(body).digest('hex');
    }

    const now = Date.now();

    try {
      assertPublicUrl(sub.webhookUrl, 'Webhook URL');
      const response = await fetch(sub.webhookUrl, {
        method: 'POST',
        headers,
        body,
        // A redirect could lead to an internal address, whose answer the delivery log would show
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });

      const responseBody = await response.text().catch(() => '');
      const truncatedBody = responseBody.slice(0, 1000);

      if (response.ok) {
        await this.store.updateDelivery(deliveryId, {
          status: 'delivered',
          attempts: (await this.getAttempts(deliveryId)) + 1,
          lastAttemptAt: now,
          responseStatus: response.status,
          responseBody: truncatedBody,
        });
        this.logger.debug(
          {
            deliveryId,
            status: response.status,
          },
          'EventDispatcher: delivery succeeded'
        );
        return;
      }

      await this.handleFailure(deliveryId, sub, now, response.status, truncatedBody, null);
    } catch (err) {
      const errorMessage = errorToString(err);
      await this.handleFailure(deliveryId, sub, now, null, null, errorMessage);
    }
  }

  private async handleFailure(
    deliveryId: string,
    sub: EventSubscription,
    now: number,
    responseStatus: number | null,
    responseBody: string | null,
    error: string | null
  ): Promise<void> {
    const currentAttempts = (await this.getAttempts(deliveryId)) + 1;
    const maxAttempts = 1 + (sub.retryPolicy.maxRetries ?? 3);

    if (currentAttempts >= maxAttempts) {
      await this.store.updateDelivery(deliveryId, {
        status: 'failed',
        attempts: currentAttempts,
        lastAttemptAt: now,
        responseStatus,
        responseBody,
        error,
      });
      this.logger.warn(
        {
          deliveryId,
          attempts: currentAttempts,
        },
        'EventDispatcher: max retries exhausted'
      );
      return;
    }

    const backoffMs = (sub.retryPolicy.backoffMs ?? 1000) * 2 ** (currentAttempts - 1);
    const nextRetryAt = now + backoffMs;

    await this.store.updateDelivery(deliveryId, {
      status: 'retrying',
      attempts: currentAttempts,
      lastAttemptAt: now,
      nextRetryAt,
      responseStatus,
      responseBody,
      error,
    });
    this.logger.debug(
      {
        deliveryId,
        nextRetryAt,
        attempts: currentAttempts,
      },
      'EventDispatcher: scheduled retry'
    );
  }

  private async getAttempts(deliveryId: string): Promise<number> {
    const delivery = await this.store.getDelivery(deliveryId);
    return delivery?.attempts ?? 0;
  }
}
