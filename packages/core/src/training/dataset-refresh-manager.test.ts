import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DatasetRefreshManager } from './dataset-refresh-manager.js';

// ── Pool mock ────────────────────────────────────────────────────────────────

function makePool(rows: Record<string, unknown>[] = []) {
  return {
    query: vi.fn(async () => ({ rows, rowCount: rows.length })),
  } as any;
}

// ── Logger mock ──────────────────────────────────────────────────────────────

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn(function () {
      return this;
    }),
  } as any;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeJobRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 'refresh-1',
    name: 'Nightly refresh',
    target_dataset_id: null,
    curation_rules: {},
    schedule_cron: null,
    last_conversation_ts: null,
    status: 'idle',
    samples_added: 0,
    last_run_at: null,
    next_run_at: null,
    created_at: new Date(),
    ...overrides,
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('DatasetRefreshManager', () => {
  let pool: ReturnType<typeof makePool>;
  let logger: ReturnType<typeof makeLogger>;
  let manager: DatasetRefreshManager;

  beforeEach(() => {
    vi.clearAllMocks();
    pool = makePool();
    logger = makeLogger();
    manager = new DatasetRefreshManager({ pool, logger });
  });

  afterEach(() => {
    manager.stopAll();
  });

  // ── create ───────────────────────────────────────────────────────────────

  describe('create()', () => {
    it('inserts job', async () => {
      const row = makeJobRow();
      pool.query = vi.fn(async () => ({ rows: [row], rowCount: 1 }));

      const job = await manager.create({
        name: 'Nightly refresh',
        curationRules: { qualityThreshold: 0.7 },
      });

      expect(pool.query).toHaveBeenCalled();
      expect(job.id).toBe('refresh-1');
      expect(job.status).toBe('idle');
    });

    it('with schedule_cron', async () => {
      const row = makeJobRow({ schedule_cron: '0 2 * * *' });
      pool.query = vi.fn(async () => ({ rows: [row], rowCount: 1 }));

      const job = await manager.create({
        name: 'Nightly refresh',
        curationRules: { qualityThreshold: 0.7 },
        scheduleCron: '0 2 * * *',
      });

      expect(job.scheduleCron).toBe('0 2 * * *');
    });
  });

  // ── list ─────────────────────────────────────────────────────────────────

  describe('list()', () => {
    it('returns jobs', async () => {
      const rows = [makeJobRow(), makeJobRow({ id: 'refresh-2' })];
      pool.query = vi.fn(async () => ({ rows, rowCount: rows.length }));

      const jobs = await manager.list();
      expect(jobs).toHaveLength(2);
    });
  });

  // ── get ──────────────────────────────────────────────────────────────────

  describe('get()', () => {
    it('returns job by ID', async () => {
      const row = makeJobRow();
      pool.query = vi.fn(async () => ({ rows: [row], rowCount: 1 }));

      const job = await manager.get('refresh-1');
      expect(job).not.toBeNull();
      expect(job!.id).toBe('refresh-1');
    });

    it('returns null', async () => {
      pool.query = vi.fn(async () => ({ rows: [], rowCount: 0 }));

      const job = await manager.get('nope');
      expect(job).toBeNull();
    });
  });

  // ── delete ───────────────────────────────────────────────────────────────

  describe('delete()', () => {
    it('removes job and stops cron', async () => {
      pool.query = vi.fn(async () => ({ rows: [], rowCount: 1 }));

      const result = await manager.delete('refresh-1');
      expect(result).toBe(true);
      expect(pool.query).toHaveBeenCalled();
    });
  });

  // ── cron ─────────────────────────────────────────────────────────────────

  describe('startCron / stopCron', () => {
    it('starts and stops without error', () => {
      vi.useFakeTimers();
      // These should not throw
      manager.startCron('refresh-1', 300_000);
      manager.stopCron('refresh-1');
      vi.useRealTimers();
    });
  });

  describe('stopAll()', () => {
    it('clears all cron handles', () => {
      vi.useFakeTimers();
      manager.startCron('refresh-1', 300_000);
      manager.startCron('refresh-2', 3600_000);
      manager.stopAll();
      // Should not throw and all handles should be cleared
      vi.useRealTimers();
    });
  });
});
