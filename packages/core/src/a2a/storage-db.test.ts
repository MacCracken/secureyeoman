/** Needs PostgreSQL, see vitest.db.config.ts. */

import { beforeAll, describe, expect, it } from 'vitest';
import { setupTestDb } from '../test-setup.js';
import { A2AStorage } from './storage.js';

describe.skipIf(!process.env.TEST_DB_HOST)('A2AStorage with a database', () => {
  beforeAll(setupTestDb);

  it('keeps the trust of a peer for the address that got it', async () => {
    const storage = new A2AStorage();
    const id = crypto.randomUUID();
    const add = (url: string, trustLevel?: 'untrusted' | 'trusted') =>
      storage.addPeer({ id, name: 'agent', url, publicKey: '', trustLevel });

    expect((await add('http://agent.test:8099')).trustLevel).toBe('untrusted');
    await storage.updatePeer(id, { trustLevel: 'trusted' });
    expect((await add('http://agent.test:8099')).trustLevel).toBe('trusted');

    // Anyone can say that he is this agent.
    expect((await add('http://other.test:8099')).trustLevel).toBe('untrusted');
    expect((await add('http://127.0.0.1:8099', 'trusted')).trustLevel).toBe('trusted');
    await storage.removePeer(id);
  });
});
