/** The security policy as the gateway changes it, stores it and has it again after a restart. */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ConfigSchema } from '@secureyeoman/shared';
import { SecureYeoman } from './secureyeoman.js';
import { getPool } from './storage/pg-pool.js';
import { setupTestDb, teardownTestDb, truncateAllTables } from './test-setup.js';

/** Far enough for the policy: with a configuration, but without the parts of the gateway. */
function gateway(): SecureYeoman & { loadSecurityPolicyFromDb(): Promise<void> } {
  const secureYeoman = new SecureYeoman();
  Object.assign(secureYeoman, { config: ConfigSchema.parse({}), initialized: true });
  return secureYeoman as never;
}

describe('the security policy (database)', () => {
  beforeAll(async () => {
    await setupTestDb();
    await truncateAllTables();
  });

  afterAll(async () => {
    await teardownTestDb();
  });

  it('keeps allowSimulation, by which the dashboard shows the simulation', async () => {
    const running = gateway();
    expect(running.getConfig().security.allowSimulation).toBe(false);

    running.updateSecurityPolicy({ allowSimulation: true });
    expect(running.getConfig().security.allowSimulation).toBe(true);
    await vi.waitFor(async () => {
      const { rows } = await getPool().query('SELECT key, value FROM security.policy');
      expect(rows).toEqual([{ key: 'allowSimulation', value: 'true' }]);
    });

    const restarted = gateway();
    await restarted.loadSecurityPolicyFromDb();
    expect(restarted.getConfig().security.allowSimulation).toBe(true);
  });
});
