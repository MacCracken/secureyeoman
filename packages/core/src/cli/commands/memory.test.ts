import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAuditRoutes, rateLimitWindows } from '../../brain/audit/audit-routes.js';
import type { MemoryAuditStorage } from '../../brain/audit/audit-store.js';
import type { MemoryAuditScheduler } from '../../brain/audit/scheduler.js';
import { registerBrainRoutes, type BrainRoutesOptions } from '../../brain/brain-routes.js';
import type { CognitiveStats, KnowledgeEntry, Memory } from '../../brain/types.js';
import { gatewayError, runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import { memoryCommand } from './memory.js';

const local = vi.hoisted(() => ({
  boot: vi.fn(),
  cleanup: vi.fn(async () => undefined),
  getStats: vi.fn(),
  queryMemories: vi.fn(),
  queryKnowledge: vi.fn(),
  getCognitiveStats: vi.fn(),
}));
vi.mock('../lite-bootstrap.js', () => ({ liteBootstrap: local.boot }));
vi.mock('../../brain/storage.js', () => ({
  BrainStorage: class {
    getStats = local.getStats;
    queryMemories = local.queryMemories;
    queryKnowledge = local.queryKnowledge;
  },
}));
vi.mock('../../brain/cognitive-memory-store.js', () => ({
  CognitiveMemoryStorage: class {
    getCognitiveStats = local.getCognitiveStats;
  },
}));

const ID = '01890a5d-ac96-774b-bcce-b302099a8057';
const memory: Memory = {
  id: ID,
  personalityId: null,
  type: 'semantic',
  content: 'x'.repeat(250),
  source: 'chat',
  context: {},
  importance: 0.75,
  accessCount: 1,
  lastAccessedAt: null,
  expiresAt: null,
  createdAt: 0,
  updatedAt: 0,
};
const knowledge: KnowledgeEntry = {
  id: ID,
  personalityId: null,
  topic: 'tea brewing',
  content: 'Steep for three minutes',
  source: 'user',
  confidence: 0.9,
  supersedes: null,
  createdAt: 0,
  updatedAt: 0,
};
const stats = {
  memories: { total: 7, byType: { semantic: 7 } },
  knowledge: { total: 3 },
  skills: { total: 1 },
};
const activation: CognitiveStats = {
  topMemories: [{ id: ID, activation: 1.23456 }],
  topDocuments: [{ id: 'doc-1', activation: 0.5 }],
  associationCount: 4,
  avgAssociationWeight: 0.25,
  accessTrend: [{ day: '2026-01-31', count: 9 }],
};
const report = {
  id: ID,
  scope: 'weekly',
  status: 'completed',
  startedAt: Date.UTC(2026, 0, 31),
  error: null,
};
const consolidation = {
  totalCandidates: 5,
  summary: { merged: 2, replaced: 1, updated: 0, keptSeparate: 2, skipped: 0 },
};

const brain = {
  recall: vi.fn(async (_query: object) => [memory]),
  queryKnowledge: vi.fn(async (_query: object) => [knowledge]),
  getStats: vi.fn(async () => stats),
  runConsolidation: vi.fn(async () => consolidation),
  vectorEnabled: true,
  reindex: vi.fn(async () => ({ memories: 7, knowledge: 3 })),
};
const cognitive = { getCognitiveStats: vi.fn(async () => activation) };
const scheduler = {
  runManualAudit: vi.fn(async (_scope: string, _personalityId?: string): Promise<object> => report),
  getSchedules: vi.fn(() => ({ daily: '30 3 * * *' })),
  setSchedule: vi.fn(async () => undefined),
};
const store = {
  listReports: vi.fn(async (_query: object) => [report]),
  getReport: vi.fn(async (id: string) => (id === ID ? report : null)),
  approveReport: vi.fn(async (id: string, _by: string) => (id === ID ? report : null)),
  getHealthMetrics: vi.fn(async () => ({
    healthScore: 88,
    avgImportance: 0.6,
    expiringWithin7Days: 2,
    lastAuditAt: null as number | null,
  })),
};

let server: Answer;
beforeEach(async () => {
  vi.clearAllMocks();
  rateLimitWindows.clear();
  local.boot.mockResolvedValue({ cleanup: local.cleanup });
  const app = Fastify();
  registerBrainRoutes(app, {
    brainManager: brain,
    cognitiveMemoryManager: cognitive,
  } as unknown as BrainRoutesOptions);
  registerAuditRoutes(app, {
    auditScheduler: scheduler as unknown as MemoryAuditScheduler,
    auditStorage: store as unknown as MemoryAuditStorage,
  });
  await app.ready();
  server = servedBy(app);
});

const run = (...argv: string[]) => runCommand(memoryCommand, argv, server);

describe('memory', () => {
  it('shows help', async () => {
    for (const flag of ['--help', '-h']) {
      const { code, out } = await run(flag);
      expect(code).toBe(0);
      for (const word of ['reindex', 'schedule', '--token', '--local', '--limit', '--scope']) {
        expect(out).toContain(word);
      }
    }
  });

  it.each([
    [],
    ['nope'],
    ['search'],
    ['audit', 'show'],
    ['audit', 'approve'],
    ['audit', 'nope'],
    ['schedule', 'nope'],
    ['schedule', 'set', '--scope', 'daily'],
    ['schedule', 'set', '--cron', '0 0 * * *'],
    ['memories', '--limit', 'many'],
    ['memories', '--limit', '0'],
    ['memories', '--limit', '201'],
  ])('refuses wrong arguments without a request (%#)', async (...argv) => {
    const { code, err, requests } = await run(...argv);
    expect(code).toBe(1);
    expect(err).not.toBe('');
    expect(requests).toEqual([]);
  });

  it('searches the memories and shows their text', async () => {
    const { code, out, requests } = await run('search', 'green', 'tea & milk');
    expect(requests[0]).toMatchObject({ method: 'GET', path: '/api/v1/brain/memories' });
    expect(brain.recall).toHaveBeenCalledWith({ search: 'green tea & milk', limit: 10 });
    expect(code).toBe(0);
    expect(out).toContain(`[semantic] ${ID}\n${'x'.repeat(200)}...\n`);
    brain.recall.mockResolvedValueOnce([]);
    expect((await run('search', 'tea')).out).toContain('No similar memories found');
  });

  it('lists the memories with full IDs', async () => {
    const { code, out } = await run('memories', '--limit', '50');
    expect(brain.recall).toHaveBeenCalledWith({ limit: 50 });
    expect(code).toBe(0);
    expect(out).toMatch(new RegExp(`${ID} +semantic +0\\.75 +${'x'.repeat(40)}\\.\\.\\.\n`));
    expect(out).not.toContain('there may be more');
    brain.recall.mockResolvedValueOnce([]);
    expect((await run('memories')).out).toBe('No memories found.\n');
  });

  it('lists the knowledge with its topics', async () => {
    const { code, out } = await run('knowledge', '--limit', '1');
    expect(brain.queryKnowledge).toHaveBeenCalledWith({ limit: 1 });
    expect(code).toBe(0);
    expect(out).toMatch(new RegExp(`${ID} +tea brewing +Steep for three minutes`));
    expect(out).toContain('Only 1 shown (--limit)');
    brain.queryKnowledge.mockResolvedValueOnce([]);
    expect((await run('knowledge')).out).toBe('No knowledge entries found.\n');
  });

  it('shows the statistics and the health', async () => {
    const { code, out } = await run('stats');
    expect(code).toBe(0);
    expect(out).toContain('  memories: {"total":7,"byType":{"semantic":7}}\n');
    expect(out).toContain('  knowledge: {"total":3}\n');
    expect(out).toContain('Health Score: 88/100');
    expect(out).toContain('Last Audit: Never');
  });

  it('shows the statistics of sy-core, which has no health', async () => {
    const { code, out } = await runCommand(memoryCommand, ['stats'], ({ path }) =>
      path === '/api/v1/brain/stats' ? { memoriesTotal: 7, knowledgeTotal: 3 } : undefined
    );
    expect(code).toBe(0);
    expect(out).toBe('\nMemory Statistics:\n  memoriesTotal: 7\n  knowledgeTotal: 3\n\n');
  });

  it('consolidates', async () => {
    const { code, out } = await run('consolidate');
    expect(code).toBe(0);
    expect(out).toContain('Candidates: 5  (merged 2, replaced 1, updated 0, kept separate 2');
    const quiet = await runCommand(
      memoryCommand,
      ['consolidate'],
      () => new Response(null, { status: 204 })
    );
    expect(quiet).toMatchObject({ code: 0, out: '' });
    expect(quiet.err).toContain('Memory consolidation triggered');
  });

  it('rebuilds the index, and says how much there is to do', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const { code, out, requests } = await run('reindex');
    expect(requests[0]).toMatchObject({ method: 'POST', path: '/api/v1/brain/reindex' });
    // The answer comes once all is indexed
    expect(timeout.mock.lastCall![0]).toBeGreaterThan(60_000);
    timeout.mockRestore();
    expect(code).toBe(0);
    expect(out).toBe('Reindex finished: 7 memories, 3 knowledge entries\n');
    // As sy-core answers when there is nothing to do.
    const nothing = { message: 'Everything is indexed', memoriesCount: 0, knowledgeCount: 0 };
    expect((await runCommand(memoryCommand, ['reindex'], () => nothing)).out).toBe(
      'Everything is indexed: 0 memories, 0 knowledge entries\n'
    );
  });

  it('runs an audit', async () => {
    const { code, out } = await run('audit', 'run', '--scope', 'weekly', '--personality-id', 'p-1');
    expect(scheduler.runManualAudit).toHaveBeenCalledWith('weekly', 'p-1');
    expect(code).toBe(0);
    expect(out).toContain(`Report ID: ${ID}\n`);
    await run('audit');
    expect(scheduler.runManualAudit).toHaveBeenLastCalledWith('daily', undefined);
  });

  it('fails when the audit has failed', async () => {
    scheduler.runManualAudit.mockResolvedValue({ ...report, status: 'failed', error: 'no model' });
    const { code, out, err } = await run('audit', 'run');
    expect(code).toBe(1);
    expect(out).toContain('Error: no model');
    expect(err).toContain('✗ Memory audit failed');
    const json = await run('audit', 'run', '--json');
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toMatchObject({ report: { error: 'no model' } });
    scheduler.runManualAudit.mockResolvedValue(report);
  });

  it('lists the audits with the IDs that show and approve need', async () => {
    const { code, out } = await run('audit', 'history', '--limit', '5');
    expect(store.listReports).toHaveBeenCalledWith(expect.objectContaining({ limit: 5 }));
    expect(code).toBe(0);
    expect(out).toMatch(new RegExp(`${ID} +weekly +completed +2026-01-31 00:00:00`));

    expect(JSON.parse((await run('audit', 'show', ID)).out)).toEqual(report);
    expect((await run('audit', 'approve', ID)).out).toBe('Report approved successfully.\n');
    expect(store.approveReport).toHaveBeenCalledWith(ID, 'admin');
    store.listReports.mockResolvedValueOnce([]);
    expect((await run('audit', 'history')).out).toBe('No audit reports found.\n');
  });

  it('shows and sets the schedule', async () => {
    expect((await run('schedule')).out).toContain('  daily: 30 3 * * *\n');
    const { code, out } = await run('schedule', 'set', '--scope', 'weekly', '--cron', '0 1 * * 0');
    expect(scheduler.setSchedule).toHaveBeenCalledWith('weekly', '0 1 * * 0');
    expect(code).toBe(0);
    expect(out).toBe('Schedule for weekly updated to: 0 1 * * 0\n');
  });

  it('shows the activation', async () => {
    const { code, out } = await run('activation');
    expect(code).toBe(0);
    expect(out).toContain('Associations: 4  |  Avg Weight: 0.250');
    expect(out).toMatch(new RegExp(`Top Activated Memories:\n.*\n.*\n${ID} +1\\.235`));
    expect(out).toMatch(/2026-01-31 +9/);
    const fromSyCore = await runCommand(memoryCommand, ['activation'], () => ({
      memoryCount: 7,
      knowledgeCount: 3,
      avgRelevance: 0.4,
    }));
    expect(fromSyCore.code).toBe(0);
    expect(fromSyCore.out).toContain('  memoryCount: 7\n');
  });

  it.each([
    ['search', 'tea'],
    ['memories'],
    ['knowledge'],
    ['stats'],
    ['consolidate'],
    ['reindex'],
    ['activation'],
    ['audit', 'run'],
    ['audit', 'history'],
    ['audit', 'show', ID],
    ['audit', 'approve', ID],
    ['schedule', 'show'],
    ['schedule', 'set', '--scope', 'daily', '--cron', '0 0 * * *'],
  ])('%s: sends the token, prints JSON and shows why it fails (%#)', async (...argv) => {
    const { code, out, requests } = await run(...argv, '--json', '--token', 'sck_1');
    expect(code).toBe(0);
    expect(() => JSON.parse(out)).not.toThrow();
    expect(requests.every((r) => r.headers['X-API-Key'] === 'sck_1')).toBe(true);

    const failed = await runCommand(memoryCommand, argv, () =>
      gatewayError(400, 'Bad Request', 'The reason')
    );
    expect(failed.code).toBe(1);
    expect(failed.err).toContain('The reason (HTTP 400)');
  });

  it('encodes the ID of a report', async () => {
    const { code, err, requests } = await run('audit', 'approve', 'a/b');
    expect(requests[0]!.path).toBe('/api/v1/brain/audit/reports/a%2Fb/approve');
    expect(code).toBe(1);
    expect(err).toContain('Report not found or not pending approval (HTTP 404)');
  });

  describe('--local', () => {
    it('only reads', async () => {
      for (const argv of [['consolidate'], ['search', 'tea']]) {
        const { code, err } = await run(...argv, '--local');
        expect(code).toBe(1);
        expect(err).toContain('--local mode only supports');
      }
      expect(local.boot).not.toHaveBeenCalled();
    });

    it('reads from the database', async () => {
      local.getStats.mockResolvedValue(stats);
      local.queryMemories.mockResolvedValue([memory]);
      local.queryKnowledge.mockResolvedValue([knowledge]);
      local.getCognitiveStats.mockResolvedValue(activation);
      for (const [name, shown] of [
        ['stats', 'knowledge: {"total":3}'],
        ['memories', 'semantic'],
        ['knowledge', 'tea brewing'],
        ['activation', 'Avg Weight: 0.250'],
      ] as const) {
        const { code, out, requests } = await run(name, '--local', '--limit', '3');
        expect(code, name).toBe(0);
        expect(out).toContain(shown);
        expect(requests).toEqual([]);
        const json = await run(name, '--local', '--json');
        expect(() => JSON.parse(json.out)).not.toThrow();
      }
      expect(local.queryMemories).toHaveBeenCalledWith({ limit: 3 });
      expect(local.cleanup).toHaveBeenCalledTimes(8);
    });

    it('says when the database cannot be reached', async () => {
      local.boot.mockRejectedValueOnce(new Error('no database'));
      expect(await run('stats', '--local')).toMatchObject({ code: 1, err: 'no database\n' });
      local.getStats.mockRejectedValueOnce(new Error('no table'));
      const { code, err } = await run('stats', '--local');
      expect(code).toBe(1);
      expect(err).toBe('Local mode error: no table\n');
    });
  });
});
