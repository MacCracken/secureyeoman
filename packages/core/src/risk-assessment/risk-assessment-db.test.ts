/**
 * The risk assessment against a real PostgreSQL. Four of its checks named
 * tables and columns that do not exist; the errors were swallowed, so a check
 * that never ran counted as "nothing found".
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { RiskAssessment, RiskDomain } from '@secureyeoman/shared';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../test-setup.js';
import { getPool } from '../storage/pg-pool.js';
import { RiskAssessmentManager } from './risk-assessment-manager.js';
import { RiskAssessmentStorage } from './risk-assessment-storage.js';

const DAY_MS = 86_400_000;

describe('Risk assessment (database)', () => {
  let storage: RiskAssessmentStorage;

  beforeAll(async () => {
    await setupTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
    storage = new RiskAssessmentStorage();
  });

  afterAll(async () => {
    await teardownTestDb();
  });

  const assess = (domain: RiskDomain, pool: unknown = getPool()): Promise<RiskAssessment> =>
    new RiskAssessmentManager({ storage, pool: pool as never }).runAssessment({
      name: 'Test',
      assessmentTypes: [domain],
      windowDays: 7,
    });
  const titles = (assessment: RiskAssessment) => assessment.findings!.map((f) => f.title).sort();

  it('scores the security events of the audit log within the window', async () => {
    const now = Date.now();
    const entry = (id: string, event: string, at: number) =>
      getPool().query(
        `INSERT INTO audit.entries (id, event, level, message, "timestamp", integrity_version,
                                    integrity_signature, integrity_previous_hash)
         VALUES ($1, $2, 'warn', 'test', $3, '1', 's', 'h')`,
        [id, event, at]
      );
    await entry('1', 'injection_attempt', now - DAY_MS);
    await entry('2', 'injection_attempt', now - 8 * DAY_MS); // before the window
    await entry('3', 'anomaly', now);
    await entry('4', 'sandbox_violation', now);
    await entry('5', 'ai_request', now);

    const result = await assess('security');
    expect(result).toMatchObject({ status: 'completed', domainScores: { security: 15 + 10 + 20 } });
    expect(titles(result)).toEqual(['Injection Attempts Detected', 'Sandbox Violations']);
  });

  it('scores integrations, A2A peers and heartbeat errors', async () => {
    const pool = getPool();
    const now = Date.now();
    await pool.query(
      `INSERT INTO integration.integrations (id, platform, display_name, enabled, status, created_at, updated_at)
       VALUES ('up', 'slack', 'Up', true, 'connected', 0, 0),
              ('down', 'slack', 'Down', true, 'disconnected', 0, 0),
              ('broken', 'slack', 'Broken', true, 'error', 0, 0),
              ('off', 'slack', 'Switched off', false, 'disconnected', 0, 0)`
    );
    await pool.query(
      `INSERT INTO a2a.peers (id, url, trust_level, status)
       VALUES ('stranger', 'https://a', 'untrusted', 'online'),
              ('gone', 'https://b', 'untrusted', 'offline'),
              ('friend', 'https://c', 'trusted', 'online')`
    );
    await pool.query(
      `INSERT INTO proactive.heartbeat_log (id, check_name, ran_at, status, message, duration_ms)
       VALUES ('1', 'memory', $1, 'error', '', 1),
              ('2', 'memory', $1, 'ok', '', 1),
              ('3', 'memory', $2, 'error', '', 1)`,
      [now, now - 2 * DAY_MS]
    );

    const result = await assess('infrastructure');
    expect(result).toMatchObject({
      status: 'completed',
      domainScores: { infrastructure: 2 * 10 + 5 + 5 },
    });
    expect(titles(result)).toEqual(['Disconnected Integrations', 'Online Untrusted A2A Peers']);
  });

  it('runs every check on an empty database', async () => {
    for (const domain of [
      'security',
      'autonomy',
      'governance',
      'infrastructure',
      'external',
    ] as const) {
      const result = await assess(domain);
      expect(result.status).toBe('completed');
      expect(titles(result).filter((t) => t.startsWith('Not Checked'))).toEqual([]);
    }
  });

  it('reports a check that could not run instead of passing it', async () => {
    const pool = { query: () => Promise.reject(new Error('permission denied')) };
    const infrastructure = await assess('infrastructure', pool);
    expect(infrastructure.status).toBe('completed');
    expect(titles(infrastructure)).toEqual([
      'Not Checked: A2A peers',
      'Not Checked: Heartbeat errors',
      'Not Checked: Integrations',
      'Not Checked: MCP server health',
    ]);
    expect(infrastructure.findings![0]!.description).toContain('permission denied');

    for (const domain of ['security', 'autonomy', 'governance', 'external'] as const) {
      const result = await assess(domain, pool);
      expect(
        titles(result).some((t) => t.startsWith('Not Checked')),
        domain
      ).toBe(true);
    }
  });

  it('lists the assessments of one status', async () => {
    const done = await assess('external');
    await storage.create({ name: 'Waiting', assessmentTypes: ['external'], windowDays: 7 });

    const completed = await storage.list({ status: 'completed' });
    expect(completed.total).toBe(1);
    expect(completed.items.map((a) => a.id)).toEqual([done.id]);
    expect((await storage.list()).total).toBe(2);
  });
});
