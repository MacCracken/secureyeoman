/**
 * WebhookDeliveryStorage — which webhook deliveries were taken in, so that none is processed
 * twice: a signature stays valid, and whoever has seen a request could send it again.
 */

import { PgBaseStorage } from '../storage/pg-base.js';

const KEEP_MS = 90 * 24 * 60 * 60 * 1000;

export class WebhookDeliveryStorage extends PgBaseStorage {
  /** Whether the delivery is new. From then on it is known. */
  async claim(id: string): Promise<boolean> {
    const now = Date.now();
    await this.execute('DELETE FROM integration.webhook_deliveries WHERE received_at < $1', [
      now - KEEP_MS,
    ]);
    const added = await this.execute(
      `INSERT INTO integration.webhook_deliveries (id, received_at) VALUES ($1, $2)
       ON CONFLICT (id) DO NOTHING`,
      [id, now]
    );
    return added > 0;
  }

  /** Forget a delivery that could not be processed: the sender may try again. */
  async release(id: string): Promise<void> {
    await this.execute('DELETE FROM integration.webhook_deliveries WHERE id = $1', [id]);
  }
}
