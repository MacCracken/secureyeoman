/**
 * Memory Audit Scheduler — Three cron schedules for daily/weekly/monthly audits.
 *
 * Uses brain.meta for schedule persistence and concurrency locking.
 * 60-second check interval (same pattern as ConsolidationManager).
 *
 * Phase 118: Memory Audits, Compression & Reorganization.
 */

import type { BrainStorage } from '../storage.js';
import type { SecureLogger } from '../../logging/logger.js';
import type { MemoryAuditScope, MemoryAuditReport } from '@secureyeoman/shared';
import type { MemoryAuditEngine } from './engine.js';
import type { MemoryAuditPolicy } from './policy.js';

const META_PREFIX = 'audit:schedule:';
const LOCK_KEY = 'audit:lock';
const LOCK_TTL_MS = 10 * 60 * 1000; // 10 minutes

/** Two audits at once would both compress and merge the same entries. */
export class AuditRunningError extends Error {
  constructor() {
    super('Another memory audit is running');
    this.name = 'AuditRunningError';
  }
}

export class MemoryAuditScheduler {
  private readonly brainStorage: BrainStorage;
  private readonly engine: MemoryAuditEngine;
  private readonly policy: MemoryAuditPolicy;
  private readonly logger: SecureLogger;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private history: MemoryAuditReport[] = [];
  private schedules: Record<MemoryAuditScope, string>;
  private running = false;

  constructor(opts: {
    brainStorage: BrainStorage;
    engine: MemoryAuditEngine;
    policy: MemoryAuditPolicy;
    logger: SecureLogger;
  }) {
    this.brainStorage = opts.brainStorage;
    this.engine = opts.engine;
    this.policy = opts.policy;
    this.logger = opts.logger;

    // Initialize from policy defaults
    this.schedules = {
      daily: this.policy.getSchedule('daily'),
      weekly: this.policy.getSchedule('weekly'),
      monthly: this.policy.getSchedule('monthly'),
    };
  }

  // ── Lifecycle ──────────────────────────────────────────────

  start(): void {
    if (this.schedulerTimer) return;
    if (!this.policy.isEnabled()) {
      this.logger.info('Memory audit scheduler disabled by policy');
      return;
    }

    // Load persisted schedules
    void this.loadSchedules().catch((e: unknown) => {
      this.logger.warn({ error: String(e) }, 'Failed to load audit schedules');
    });

    this.schedulerTimer = setInterval(() => {
      this.checkSchedules();
    }, 60 * 1000);

    this.logger.info(
      {
        schedules: JSON.stringify(this.schedules),
      },
      'Memory audit scheduler started'
    );
  }

  stop(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.logger.info('Memory audit scheduler stopped');
  }

  // ── Schedule Management ────────────────────────────────────

  getSchedules(): Record<MemoryAuditScope, string> {
    return { ...this.schedules };
  }

  async setSchedule(scope: MemoryAuditScope, cron: string): Promise<void> {
    this.schedules[scope] = cron;
    await this.brainStorage.setMeta(`${META_PREFIX}${scope}`, cron);
    this.logger.info({ scope, cron }, 'Audit schedule updated');
  }

  // ── Manual Audit ───────────────────────────────────────────

  async runManualAudit(
    scope: MemoryAuditScope,
    personalityId?: string
  ): Promise<MemoryAuditReport> {
    this.logger.info({ scope, personalityId }, 'Manual audit triggered');
    return this.runLocked(() => this.engine.runAudit(scope, personalityId));
  }

  getHistory(): MemoryAuditReport[] {
    return [...this.history];
  }

  // ── Private ────────────────────────────────────────────────

  private async loadSchedules(): Promise<void> {
    for (const scope of ['daily', 'weekly', 'monthly'] as MemoryAuditScope[]) {
      try {
        const val = await this.brainStorage.getMeta(`${META_PREFIX}${scope}`);
        if (val) this.schedules[scope] = val;
      } catch {
        // Use policy defaults
      }
    }
  }

  private checkSchedules(): void {
    if (this.running) return;

    const now = new Date();
    for (const scope of ['daily', 'weekly', 'monthly'] as MemoryAuditScope[]) {
      if (this.matchesCron(this.schedules[scope], now)) {
        void this.runScheduledAudit(scope);
        return; // Only one audit at a time
      }
    }
  }

  private async runScheduledAudit(scope: MemoryAuditScope): Promise<void> {
    this.running = true;
    try {
      await this.runLocked(() => this.engine.runAudit(scope));
    } catch (err) {
      if (err instanceof AuditRunningError) {
        this.logger.info({ scope }, 'Scheduled audit skipped: another one is running');
      } else {
        this.logger.error({ error: String(err), scope }, 'Scheduled audit failed');
      }
    } finally {
      this.running = false;
    }
  }

  /** Run an audit while no other one runs, on this server or another. */
  private async runLocked(audit: () => Promise<MemoryAuditReport>): Promise<MemoryAuditReport> {
    if (!(await this.brainStorage.acquireLock(LOCK_KEY, LOCK_TTL_MS))) {
      throw new AuditRunningError();
    }
    // An audit that asks a model for summaries can outlast the lock
    const renewal = setInterval(() => {
      this.brainStorage.renewLock(LOCK_KEY).catch((err: unknown) => {
        this.logger.warn({ error: String(err) }, 'Audit lock not renewed');
      });
    }, LOCK_TTL_MS / 5);
    try {
      const report = await audit();
      this.history.unshift(report);
      if (this.history.length > 50) this.history.length = 50;
      return report;
    } finally {
      clearInterval(renewal);
      await this.brainStorage.releaseLock(LOCK_KEY).catch((err: unknown) => {
        this.logger.warn({ error: String(err) }, 'Audit lock not released; it will run out');
      });
    }
  }

  /** Full 5-field cron matching (reused from ConsolidationManager pattern). */
  private matchesCron(cron: string, now: Date): boolean {
    const parts = cron.split(/\s+/);
    if (parts.length < 5) return false;

    const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;

    const matches = (field: string | undefined, value: number): boolean => {
      if (!field || field === '*') return true;
      return field.split(',').some((f) => parseInt(f.trim(), 10) === value);
    };

    const matchesMinute = matches(minute, now.getMinutes());
    const matchesHour = matches(hour, now.getHours());
    const matchesDayOfMonth = matches(dayOfMonth, now.getDate());
    const matchesMonth = matches(month, now.getMonth() + 1);

    const currentDow = now.getDay();
    const matchesDayOfWeek =
      dayOfWeek === '*' ||
      dayOfWeek!.split(',').some((f) => {
        const v = parseInt(f.trim(), 10);
        return v === currentDow || (v === 7 && currentDow === 0);
      });

    return matchesMinute && matchesHour && matchesDayOfMonth && matchesMonth && matchesDayOfWeek;
  }
}
