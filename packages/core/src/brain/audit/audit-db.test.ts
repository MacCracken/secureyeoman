/**
 * Memory audits against a real PostgreSQL: the storage, and whole audits with
 * the real compressor, reorganizer and coherence checker. brain.audit_reports
 * and brain.memory_archive were missing, so no audit could even start.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { MemoryAuditPolicySchema, type MemoryAuditScope } from '@secureyeoman/shared';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../../test-setup.js';
import { createNoopLogger } from '../../logging/logger.js';
import { getPool } from '../../storage/pg-pool.js';
import { BrainManager } from '../manager.js';
import { BrainStorage } from '../storage.js';
import { MemoryAuditStorage } from './audit-store.js';
import { KnowledgeGraphCoherenceChecker } from './coherence-checker.js';
import { MemoryCompressor } from './compressor.js';
import { MemoryAuditEngine } from './engine.js';
import { MemoryAuditPolicy } from './policy.js';
import { MemoryReorganizer } from './reorganizer.js';
import { AuditRunningError, MemoryAuditScheduler } from './scheduler.js';

const DAY_MS = 86_400_000;

describe('Memory audits (database)', () => {
  const logger = createNoopLogger();
  let brain: BrainStorage;
  let audits: MemoryAuditStorage;

  beforeAll(async () => {
    await setupTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
    brain = new BrainStorage();
    audits = new MemoryAuditStorage();
  });

  afterAll(async () => {
    await teardownTestDb();
  });

  const policy = new MemoryAuditPolicy(MemoryAuditPolicySchema.parse({ enabled: true }));

  function makeEngine(activePersonalityId: string | null = null) {
    const brainManager = new BrainManager(
      brain,
      { enabled: true, importanceDecayRate: 0, importanceFloor: 0 } as never,
      { logger } as never
    );
    brainManager.setActivePersonality(activePersonalityId);
    return new MemoryAuditEngine({
      brainStorage: brain,
      auditStorage: audits,
      policy,
      brainManager,
      compressor: new MemoryCompressor({
        brainStorage: brain,
        auditStorage: audits,
        policy,
        logger,
      }),
      reorganizer: new MemoryReorganizer({ brainStorage: brain, auditStorage: audits, logger }),
      coherenceChecker: new KnowledgeGraphCoherenceChecker({ brainStorage: brain, logger }),
      logger,
    });
  }

  const runAudit = (scope: MemoryAuditScope, personalityId?: string) =>
    makeEngine().runAudit(scope, personalityId);

  /** An episodic memory old enough for the daily compression. */
  async function oldMemory(content: string, personalityId?: string) {
    const memory = await brain.createMemory(
      { type: 'episodic', content, source: 'test', importance: 0.6 },
      personalityId
    );
    await getPool().query('UPDATE brain.memories SET created_at = $1 WHERE id = $2', [
      Date.now() - 90 * DAY_MS,
      memory.id,
    ]);
    return memory;
  }

  describe('MemoryAuditStorage', () => {
    it('stores a report and its later updates', async () => {
      const report = await audits.createReport({ scope: 'daily', personalityId: 'p1' });
      expect(report).toMatchObject({
        tenantId: 'default',
        personalityId: 'p1',
        scope: 'daily',
        status: 'running',
        completedAt: null,
        preSnapshot: null,
      });
      expect(report.startedAt).toBeGreaterThan(Date.now() - 60_000);

      const preSnapshot = { totalMemories: 3, totalKnowledge: 1, byType: {}, avgImportance: 0.5 };
      await audits.updateReport(report.id, { preSnapshot });
      const done = await audits.updateReport(report.id, { status: 'completed', completedAt: 5 });
      expect(done).toEqual({ ...report, preSnapshot, status: 'completed', completedAt: 5 });
      expect(await audits.getReport(report.id)).toEqual(done);
    });

    it('does not know a report by an id that is no UUID', async () => {
      expect(await audits.getReport('nonsense')).toBeNull();
      expect(await audits.approveReport('nonsense', 'admin')).toBeNull();
    });

    it('lists reports by scope, personality and status, newest first', async () => {
      const first = await audits.createReport({ scope: 'daily', personalityId: 'p1' });
      const second = await audits.createReport({ scope: 'weekly' });
      await getPool().query('UPDATE brain.audit_reports SET started_at = 1 WHERE id = $1', [
        first.id,
      ]);
      const ids = async (opts: Parameters<typeof audits.listReports>[0]) =>
        (await audits.listReports(opts)).map((r) => r.id);
      expect(await ids({})).toEqual([second.id, first.id]);
      expect(await ids({ scope: 'daily', personalityId: 'p1', status: 'running' })).toEqual([
        first.id,
      ]);
      expect(await ids({ limit: 1, offset: 1 })).toEqual([first.id]);
    });

    it('approves a report once, and only one that waits for it', async () => {
      const report = await audits.createReport({ scope: 'daily' });
      expect(await audits.approveReport(report.id, 'ada')).toBeNull();
      await audits.updateReport(report.id, { status: 'pending_approval' });
      expect(await audits.approveReport(report.id, 'ada')).toMatchObject({
        status: 'completed',
        approvedBy: 'ada',
        approvedAt: expect.any(Number),
      });
      expect(await audits.approveReport(report.id, 'ada')).toBeNull();
    });

    it('archives memories and deletes old archives', async () => {
      const report = await audits.createReport({ scope: 'daily' });
      const entry = await audits.archiveMemory({
        originalMemoryId: 'memory-1',
        personalityId: 'p1',
        originalContent: 'text',
        originalImportance: 0.7,
        originalContext: { topic: 'x' },
        transformType: 'compressed',
        auditReportId: report.id,
      });
      expect(entry).toMatchObject({
        originalMemoryId: 'memory-1',
        personalityId: 'p1',
        originalImportance: 0.7,
        originalContext: { topic: 'x' },
        transformType: 'compressed',
        auditReportId: report.id,
        archivedAt: expect.any(Number),
      });
      expect(await audits.getArchiveForMemory('memory-1')).toEqual([entry]);
      expect(await audits.cleanupOldArchives(DAY_MS)).toBe(0);
      expect(await audits.cleanupOldArchives(-DAY_MS)).toBe(1);
    });

    it('measures memory health', async () => {
      expect(await audits.getHealthMetrics()).toMatchObject({
        healthScore: 90, // no audit yet
        totalMemories: 0,
        avgImportance: 0,
        lastAuditAt: null,
      });

      const now = Date.now();
      for (const [importance, expiresAt] of [
        [0.1, now + DAY_MS],
        [0.9, null],
      ] as const) {
        await brain.createMemory(
          {
            type: 'semantic',
            content: `importance ${importance}`,
            source: 'test',
            importance,
            expiresAt,
          } as never,
          'p1'
        );
      }
      const report = await audits.createReport({ scope: 'weekly' });
      await audits.updateReport(report.id, { status: 'completed' });

      expect(await audits.getHealthMetrics('p1')).toEqual({
        healthScore: 75, // half the memories of low importance, half about to expire
        totalMemories: 2,
        totalKnowledge: 0,
        avgImportance: 0.5,
        expiringWithin7Days: 1,
        lowImportanceRatio: 0.5,
        duplicateEstimate: 0,
        lastAuditAt: report.startedAt,
        lastAuditScope: 'weekly',
        compressionSavings: 0,
      });
      expect(await audits.getHealthMetrics('p2')).toMatchObject({ totalMemories: 0 });
    });

    it('counts the memories a personality holds more than once', async () => {
      const remember = (content: string, personalityId?: string) =>
        brain.createMemory({ type: 'semantic', content, source: 'test' }, personalityId);
      await remember('The backup runs at night.', 'p1');
      await remember('the backup  runs at night.\n', 'p1');
      await remember('The backup runs at night.', 'p1');
      await remember('The backup runs at noon.', 'p1');
      await remember('The backup runs at night.', 'p2');
      await remember('The backup runs at night.');

      expect(await audits.getHealthMetrics('p1')).toMatchObject({ duplicateEstimate: 2 });
      expect(await audits.getHealthMetrics('p2')).toMatchObject({ duplicateEstimate: 0 });
      expect(await audits.getHealthMetrics()).toMatchObject({ duplicateEstimate: 2 });
    });

    it('takes the audit of another personality for no audit', async () => {
      const report = await audits.createReport({ scope: 'daily', personalityId: 'p1' });
      await audits.updateReport(report.id, { status: 'completed' });
      expect(await audits.getHealthMetrics('p1')).toMatchObject({ lastAuditScope: 'daily' });
      expect(await audits.getHealthMetrics('p2')).toMatchObject({ lastAuditAt: null });
    });
  });

  describe('a whole audit', () => {
    it('counts the memories it covers, whichever personality is active', async () => {
      const remember = (type: 'semantic' | 'procedural' | 'preference', personalityId?: string) =>
        brain.createMemory({ type, content: type, source: 'test' }, personalityId);
      await remember('semantic', 'p1');
      await remember('procedural', 'p2');
      await remember('preference');

      const all = await makeEngine('p1').runAudit('daily');
      expect(all.preSnapshot).toMatchObject({
        totalMemories: 3,
        byType: { semantic: 1, procedural: 1, preference: 1 },
      });
      const one = await makeEngine('p1').runAudit('daily', 'p2');
      expect(one.preSnapshot).toMatchObject({
        totalMemories: 2,
        byType: { procedural: 1, preference: 1 },
      });
      expect(Object.keys(one.preSnapshot!.byType)).toHaveLength(2);
    });

    it('runs one at a time, on all servers together', async () => {
      await oldMemory('deployed gateway version seven');
      await oldMemory('gateway deployment finished without errors');
      const makeScheduler = () =>
        new MemoryAuditScheduler({ brainStorage: brain, engine: makeEngine(), policy, logger });

      const [first, second] = [makeScheduler(), makeScheduler()];
      const results = await Promise.allSettled([
        first.runManualAudit('daily'),
        second.runManualAudit('daily'),
        second.runManualAudit('daily'),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected', 'rejected']);
      for (const r of results) {
        if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(AuditRunningError);
      }
      // Two audits at once would each have written their own summary
      expect(await brain.getMemoryCount()).toBe(1);

      // The lock is free again, and one that a crashed server left behind runs out
      expect(await second.runManualAudit('daily')).toMatchObject({ status: 'completed' });
      expect(await brain.acquireLock('audit:lock', 60_000)).toBe(true);
      await expect(first.runManualAudit('daily')).rejects.toThrow(AuditRunningError);
      await getPool().query(`UPDATE brain.meta SET value = $1 WHERE key = 'audit:lock'`, [
        String(Date.now() - DAY_MS),
      ]);
      expect(await first.runManualAudit('daily')).toMatchObject({ status: 'completed' });

      // Renewing keeps a lock that would have run out, and does not bring back a free one
      expect(await brain.acquireLock('audit:lock', 60_000)).toBe(true);
      await getPool().query(`UPDATE brain.meta SET value = '1' WHERE key = 'audit:lock'`);
      await brain.renewLock('audit:lock');
      expect(await brain.acquireLock('audit:lock', 60_000)).toBe(false);
      await brain.releaseLock('audit:lock');
      await brain.renewLock('audit:lock');
      expect(await brain.acquireLock('audit:lock', 60_000)).toBe(true);
    });

    it('compresses old memories, archives the originals and reports it', async () => {
      const originals = [
        await oldMemory('deployed gateway version seven'),
        await oldMemory('gateway deployment finished without errors'),
      ];
      const report = await runAudit('daily');

      expect(report.error).toBeNull();
      expect(report).toMatchObject({
        status: 'completed',
        preSnapshot: { totalMemories: 2, avgImportance: 0.6 },
        postSnapshot: { totalMemories: 1 },
        compressionSummary: { memoriesCompressed: 1, memoriesArchived: 2, errors: [] },
        reorganizationSummary: { errors: [] },
      });
      expect(report.preSnapshot!.oldestMemoryAge).toBeGreaterThan(89 * DAY_MS);
      const [compressed] = await brain.queryMemories();
      expect(compressed).toMatchObject({ type: 'semantic', source: 'audit:compression:temporal' });
      for (const original of originals) {
        expect(await audits.getArchiveForMemory(original.id)).toEqual([
          expect.objectContaining({
            originalContent: original.content,
            transformType: 'compressed',
            auditReportId: report.id,
          }),
        ]);
      }
    });

    it('does not mix the memories of two personalities', async () => {
      await oldMemory('ada keeps the staging password rotation plan', 'p1');
      await oldMemory('ada reviews the staging password rotation', 'p1');
      const other = await oldMemory('bob prefers short answers about cooking', 'p2');

      const report = await runAudit('daily');
      expect(report.compressionSummary).toMatchObject({ memoriesCompressed: 1, errors: [] });
      expect(await brain.getMemory(other.id)).not.toBeNull();
      const [compressed] = await brain.queryMemories({ type: 'semantic' });
      expect(compressed!.personalityId).toBe('p1');
      expect(compressed!.content).not.toContain('bob');

      // Nor the figures: only p1 had two memories summed up
      expect(await audits.getHealthMetrics('p1')).toMatchObject({ compressionSavings: 2 });
      expect(await audits.getHealthMetrics('p2')).toMatchObject({ compressionSavings: 0 });
      expect(await audits.getHealthMetrics()).toMatchObject({ compressionSavings: 2 });

      // The weekly audit puts equal memories together instead of old ones
      const memory = {
        type: 'procedural',
        content: 'restart the gateway',
        source: 'test',
      } as const;
      const same = [
        await brain.createMemory(memory, 'p1'),
        await brain.createMemory(memory, 'p2'),
        await brain.createMemory(memory),
      ];
      await runAudit('weekly');
      for (const { id } of same) expect(await brain.getMemory(id)).not.toBeNull();
    });

    it('counts a merged memory for the personality that held it', async () => {
      for (const personalityId of ['p1', 'p1', 'p2']) {
        await brain.createMemory(
          { type: 'procedural', content: 'restart the gateway after an update', source: 'test' },
          personalityId
        );
      }
      const report = await runAudit('weekly');
      expect(report.compressionSummary).toMatchObject({ memoriesArchived: 1, errors: [] });
      expect(await audits.getHealthMetrics('p1')).toMatchObject({ compressionSavings: 1 });
      expect(await audits.getHealthMetrics('p2')).toMatchObject({ compressionSavings: 0 });
      expect(await audits.getHealthMetrics()).toMatchObject({ compressionSavings: 1 });
    });

    it('merges near-identical topics, once', async () => {
      const winner = await brain.createKnowledge({
        topic: 'deployment',
        content: 'Deploy on Mondays.',
        source: 'user',
        confidence: 0.9,
      });
      const loser = await brain.createKnowledge({
        topic: 'deployments',
        content: 'Use the blue cluster.',
        source: 'user',
        confidence: 0.5,
      });
      await brain.createKnowledge({
        topic: 'Deployment',
        content: 'Tell the team.',
        source: 'user',
        confidence: 0.4,
      });

      expect((await runAudit('weekly')).reorganizationSummary).toMatchObject({
        topicsMerged: 2,
        errors: [],
      });
      const merged = 'Deploy on Mondays.\n\nUse the blue cluster.\n\nTell the team.';
      expect((await brain.getKnowledge(winner.id))!.content).toBe(merged);
      expect((await brain.getKnowledge(loser.id))!.content).toContain(winner.id);

      expect((await runAudit('weekly')).reorganizationSummary).toMatchObject({ topicsMerged: 0 });
      expect((await brain.getKnowledge(winner.id))!.content).toBe(merged);
    });

    it('takes short topics for different ones unless they are equal', async () => {
      for (const topic of ['API', 'AWS', 'SSH', 'SSL', 'ssl', 'C', 'Go']) {
        await brain.createKnowledge({ topic, content: `About ${topic}.`, source: 'user' });
      }
      expect((await runAudit('weekly')).reorganizationSummary).toMatchObject({ topicsMerged: 1 });
      const contents = (await brain.queryKnowledge()).map((k) => k.content);
      expect(contents).toEqual(
        expect.arrayContaining(['About API.', 'About AWS.', 'About SSH.', 'About C.', 'About Go.'])
      );
    });

    it('leaves documents and the identities of the personalities as they are', async () => {
      const long = 'A sentence of a manual. '.repeat(100);
      const entries = [
        ['Manual [chunk 1]', long, 'document:d1:chunk0', undefined],
        ['Manual [chunk 2]', long, 'document:d1:chunk1', undefined],
        ['self-identity', 'I am Ada', 'base-knowledge', 'p1'],
        ['self-identity', 'I am Bob', 'base-knowledge', 'p2'],
        ['schedule', 'Ada works at night', 'user', 'p1'],
        ['schedule', 'Bob works by day', 'user', 'p2'],
      ] as const;
      for (const [topic, content, source, personalityId] of entries) {
        await brain.createKnowledge({ topic, content, source }, personalityId);
      }

      const report = await runAudit('monthly');
      expect(report.reorganizationSummary).toMatchObject({
        topicsMerged: 0,
        topicsSplit: 0,
        errors: [],
      });
      expect((await brain.queryKnowledge()).map((k) => k.content).sort()).toEqual(
        entries.map((e) => e[1]).sort()
      );
    });

    it('keeps the parts of a split entry with its personality', async () => {
      const paragraph = 'A long note about the network. '.repeat(40);
      await brain.createKnowledge(
        { topic: 'network', content: `${paragraph}\n\n${paragraph}`, source: 'user' },
        'p1'
      );
      expect((await runAudit('weekly')).reorganizationSummary).toMatchObject({ topicsSplit: 1 });
      const parts = await brain.queryKnowledge();
      expect(parts.map((k) => k.topic).sort()).toEqual(['network', 'network (2/2)']);
      expect(parts.every((k) => k.personalityId === 'p1')).toBe(true);
    });
  });
});
