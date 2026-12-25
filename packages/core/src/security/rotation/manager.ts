/**
 * Secret Rotation Manager — tracks secrets, auto-rotates internal ones,
 * warns on expiring external secrets.
 */

import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { SecretMetadata, RotationStatus } from './types.js';
import { RotationStorage } from './rotation-storage.js';

const MS_PER_DAY = 86_400_000;

export interface RotationManagerConfig {
  checkIntervalMs: number;
  warningDaysBeforeExpiry: number;
}

export interface RotationCallbacks {
  /**
   * Stores the new value where the next start looks for it. `db` is the transaction that
   * keeps other gateways from rotating too. When this throws, the old value stays in use.
   */
  onStore?: (name: string, newValue: string, db: pg.PoolClient) => Promise<void>;
  /** Makes everybody who works with the secrets go on with those that are stored now. */
  onRotated?: () => Promise<void>;
  onWarning?: (name: string, daysLeft: number) => void | Promise<void>;
  onError?: (err: unknown, name?: string) => void;
}

/** Whether it is time to rotate a secret that the gateway rotates by itself. */
function isDue(meta: SecretMetadata, now: number): boolean {
  if (!meta.autoRotate || meta.rotationIntervalDays === null) return false;
  return now - (meta.rotatedAt ?? meta.createdAt) >= meta.rotationIntervalDays * MS_PER_DAY;
}

export class SecretRotationManager {
  private readonly storage: RotationStorage;
  private readonly config: RotationManagerConfig;
  private callbacks: RotationCallbacks = {};
  private intervalHandle: ReturnType<typeof setInterval> | null = null;

  constructor(storage: RotationStorage, config: RotationManagerConfig) {
    this.storage = storage;
    this.config = config;
  }

  /**
   * Register rotation callbacks.
   */
  setCallbacks(cb: RotationCallbacks): void {
    this.callbacks = cb;
  }

  /**
   * Track a secret that is new, or has a new value.
   */
  async trackSecret(meta: SecretMetadata): Promise<void> {
    await this.storage.upsert(meta);
  }

  /**
   * Get the rotation status of all tracked secrets.
   */
  async getStatus(): Promise<RotationStatus[]> {
    const all = await this.storage.getAll();
    const now = Date.now();

    return all.map((m) => {
      let status: RotationStatus['status'] = 'ok';
      let daysUntilExpiry: number | null = null;

      if (m.expiresAt !== null) {
        daysUntilExpiry = Math.ceil((m.expiresAt - now) / MS_PER_DAY);
      }
      // First: a secret expires in the moment in which it is due, and is only rotated then
      if (isDue(m, now)) {
        status = 'rotation_due';
      } else if (daysUntilExpiry !== null) {
        if (daysUntilExpiry <= 0) {
          status = 'expired';
        } else if (daysUntilExpiry <= this.config.warningDaysBeforeExpiry) {
          status = 'expiring_soon';
        }
      }

      return {
        name: m.name,
        category: m.category,
        source: m.source,
        status,
        daysUntilExpiry,
        lastRotatedAt: m.rotatedAt,
        autoRotate: m.autoRotate,
        rotationIntervalDays: m.rotationIntervalDays,
        expiresAt: m.expiresAt,
        createdAt: m.createdAt,
      };
    });
  }

  /**
   * Check all secrets and auto-rotate those that are due.
   */
  async checkAndRotate(): Promise<void> {
    await this.callbacks.onRotated?.(); // by another gateway

    for (const s of await this.getStatus()) {
      if (s.status === 'rotation_due') {
        // One that cannot be rotated now is tried again, and does not keep the others
        await this.rotateSecret(s.name, true).catch((err: unknown) =>
          this.callbacks.onError?.(err, s.name)
        );
      } else if (s.status === 'expiring_soon' && s.daysUntilExpiry !== null) {
        await this.callbacks.onWarning?.(s.name, s.daysUntilExpiry);
      }
    }
  }

  /**
   * Rotate a specific secret: generate a new value, store it, then go on with it.
   * With `onlyIfDue` nothing happens when another gateway was faster. Returns the value
   * that is in use now.
   */
  async rotateSecret(name: string, onlyIfDue = false): Promise<string> {
    await this.callbacks.onRotated?.(); // so that the value replaced is the last one

    const oldValue = process.env[name];
    const newValue = randomBytes(32).toString('base64url');
    try {
      const isRotated = await this.storage.rotate(name, async (meta, db) => {
        const now = Date.now();
        if (meta.category === 'admin') {
          throw new Error(`${name} is set by the operator, and cannot be rotated`);
        }
        if (onlyIfDue && !isDue(meta, now)) return null;
        await this.callbacks.onStore?.(name, newValue, db);
        return {
          rotatedAt: now,
          expiresAt: meta.rotationIntervalDays
            ? now + meta.rotationIntervalDays * MS_PER_DAY
            : null,
        };
      });
      if (isRotated) process.env[name] = newValue;
    } catch (err) {
      // A keyring sets it when the value is stored there
      if (oldValue !== undefined) process.env[name] = oldValue;
      throw err;
    }
    await this.callbacks.onRotated?.();
    return process.env[name]!;
  }

  /**
   * Start periodic rotation checks.
   */
  start(): void {
    if (this.intervalHandle) return;

    this.intervalHandle = setInterval(() => {
      this.checkAndRotate().catch((err: unknown) => this.callbacks.onError?.(err));
    }, this.config.checkIntervalMs);

    // Don't block process exit
    this.intervalHandle.unref();
  }

  /**
   * Stop periodic checks.
   */
  stop(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }
}
