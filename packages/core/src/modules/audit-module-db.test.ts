/**
 * What deleting old audit entries does to the chain, in the database.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ConfigSchema } from '@secureyeoman/shared';
import { createNoopLogger } from '../logging/logger.js';
import { getPool } from '../storage/pg-pool.js';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../test-setup.js';
import { AuditModule } from './audit-module.js';

const config = ConfigSchema.parse({
  logging: { audit: { signingKeyEnv: 'TEST_AUDIT_SIGNING_KEY' } },
});
const DAY = 86_400_000;

let module: AuditModule;

async function start(): Promise<AuditModule> {
  module = new AuditModule({});
  await module.init({ config, logger: createNoopLogger() });
  return module;
}

const entries = async () =>
  (await getPool().query('SELECT * FROM audit.entries ORDER BY seq')).rows as {
    event: string;
    user_id: string | null;
    integrity_signature: string;
  }[];

beforeAll(setupTestDb);
afterAll(teardownTestDb);

beforeEach(async () => {
  await truncateAllTables();
  process.env.TEST_AUDIT_SIGNING_KEY = 'a signing key of at least 32 characters';
});

afterEach(async () => {
  await module.cleanup();
  delete process.env.TEST_AUDIT_SIGNING_KEY;
});

describe('audit retention', () => {
  beforeEach(async () => {
    const chain = (await start()).getAuditChain()!;
    for (let i = 0; i < 5; i++) {
      await chain.record({ event: `e${i}`, level: 'info', message: `entry ${i}` });
    }
  });

  it('keeps the newest entries, and the chain valid', async () => {
    expect(await module.enforceAuditRetention({ maxEntries: 3, appliedBy: 'admin' })).toBe(3);

    const left = await entries();
    expect(left.map((e) => e.event)).toEqual(['e3', 'e4', 'audit_retention_applied']);
    expect(left[2]!.user_id).toBe('admin');
    expect(await module.getAuditStats()).toMatchObject({ totalEntries: 3, chainValid: true });

    // The next start has nothing to repair
    await module.cleanup();
    await start();
    expect(await entries()).toEqual(left);
  });

  it('can delete every entry', async () => {
    await getPool().query('UPDATE audit.entries SET timestamp = $1', [Date.now() - 9 * DAY]);
    expect(await module.enforceAuditRetention({ maxAgeDays: 7 })).toBe(5);
    expect((await entries()).map((e) => e.event)).toEqual(['audit_retention_applied']);
    expect((await module.getAuditStats()).chainValid).toBe(true);
  });

  it('leaves an entry with a wrong clock where it is', async () => {
    await getPool().query("UPDATE audit.entries SET timestamp = 1 WHERE event IN ('e0', 'e3')");
    expect(await module.enforceAuditRetention({ maxAgeDays: 7 })).toBe(1);
    expect((await entries()).map((e) => e.event)).toContain('e3');
  });

  it('fails when the database does', async () => {
    await getPool().query('ALTER TABLE audit.entries RENAME TO gone');
    try {
      await expect(module.enforceAuditRetention({ maxAgeDays: 7 })).rejects.toThrow('entries');
    } finally {
      await getPool().query('ALTER TABLE audit.gone RENAME TO entries');
    }
  });
});
