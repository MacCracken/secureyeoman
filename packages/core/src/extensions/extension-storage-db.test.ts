/**
 * ExtensionStorage against a real PostgreSQL. Its statements wrote an
 * updated_at column that extensions.manifests and extensions.webhooks never had.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../test-setup.js';
import { ExtensionStorage } from './storage.js';
import type { ExtensionManifest } from './types.js';

const MANIFEST: ExtensionManifest = {
  id: 'ext-1',
  name: 'Recorder',
  version: '1.0.0',
  hooks: [{ point: 'memory:after-store', semantics: 'observe', priority: 10 }],
};

describe('ExtensionStorage (database)', () => {
  let storage: ExtensionStorage;

  beforeAll(async () => {
    await setupTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
    storage = new ExtensionStorage();
  });

  afterAll(async () => {
    await teardownTestDb();
  });

  it('registers an extension and replaces it when it comes again', async () => {
    expect(await storage.registerExtension(MANIFEST)).toEqual(MANIFEST);

    const next = { ...MANIFEST, version: '1.1.0', hooks: [] };
    expect(await storage.registerExtension(next)).toEqual(next);
    expect(await storage.listExtensions()).toEqual([next]);

    expect(await storage.removeExtension('ext-1')).toBe(true);
    expect(await storage.getExtension('ext-1')).toBeNull();
  });

  it('keeps the hooks of an extension that is registered again', async () => {
    await storage.registerExtension(MANIFEST);
    const hook = await storage.registerHook({
      extensionId: 'ext-1',
      hookPoint: 'memory:after-store',
      semantics: 'observe',
      priority: 10,
    });
    await storage.registerExtension({ ...MANIFEST, version: '2.0.0' });
    expect(await storage.listHooks({ extensionId: 'ext-1' })).toEqual([hook]);
    expect(hook.createdAt).toBeGreaterThan(Date.now() - 60_000);
  });

  it('changes only the given fields of a webhook', async () => {
    const webhook = await storage.registerWebhook({
      url: 'https://example.com/a',
      hookPoints: ['system:startup'],
      secret: 's3cret',
      enabled: true,
    });

    const changed = await storage.updateWebhook(webhook.id, {
      url: 'https://example.com/b',
      enabled: false,
    });
    expect(changed).toEqual({ ...webhook, url: 'https://example.com/b', enabled: false });
    expect(await storage.listWebhooks()).toEqual([changed]);
    expect(await storage.updateWebhook('no-such-webhook', { enabled: true })).toBeNull();
  });
});
