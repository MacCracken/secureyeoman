import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { RotationStorage } from './rotation-storage.js';
import { SecretRotationManager } from './manager.js';
import type { SecretMetadata } from './types.js';
import { AuthService } from '../auth.js';
import { AuthStorage } from '../auth-storage.js';
import { AuditChain, InMemoryAuditStorage } from '../../logging/audit-chain.js';
import { RBAC } from '../rbac.js';
import { RateLimiter } from '../rate-limiter.js';
import type { SecureLogger } from '../../logging/logger.js';
import { sha256 } from '../../utils/crypto.js';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../../test-setup.js';

const SIGNING_KEY = 'a]&3Gk9$mQ#vL7@pR!wZ5*xN2^bT8+dF';
const TOKEN_SECRET = 'test-token-secret-at-least-32chars!!';
const ADMIN_PASSWORD_RAW = 'test-admin-password-32chars!!';
const ADMIN_PASSWORD = sha256(ADMIN_PASSWORD_RAW);

function noopLogger(): SecureLogger {
  const noop = () => {};
  return {
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    child: () => noopLogger(),
    level: 'silent',
  };
}

function makeMeta(overrides: Partial<SecretMetadata> = {}): SecretMetadata {
  return {
    name: 'TEST_SECRET',
    createdAt: Date.now(),
    expiresAt: null,
    rotatedAt: null,
    rotationIntervalDays: null,
    autoRotate: false,
    source: 'external',
    category: 'encryption',
    ...overrides,
  };
}

beforeAll(async () => {
  await setupTestDb();
});

afterAll(async () => {
  await teardownTestDb();
});

// ── RotationStorage ─────────────────────────────────────────────────

describe('RotationStorage', () => {
  let storage: RotationStorage;

  beforeEach(async () => {
    await truncateAllTables();
    storage = new RotationStorage();
  });

  it('upsert and get secret metadata', async () => {
    const meta = makeMeta({ name: 'MY_KEY' });
    await storage.upsert(meta);
    const result = await storage.get('MY_KEY');
    expect(result).not.toBeNull();
    expect(result!.name).toBe('MY_KEY');
    expect(result!.autoRotate).toBe(false);
  });

  it('getAll returns all tracked secrets', async () => {
    await storage.upsert(makeMeta({ name: 'A' }));
    await storage.upsert(makeMeta({ name: 'B' }));
    await storage.upsert(makeMeta({ name: 'C' }));
    expect(await storage.getAll()).toHaveLength(3);
  });

  it('upsert updates existing entry', async () => {
    await storage.upsert(makeMeta({ name: 'X', autoRotate: false }));
    await storage.upsert(makeMeta({ name: 'X', autoRotate: true }));
    const result = await storage.get('X');
    expect(result!.autoRotate).toBe(true);
  });

  it('updateSchedule changes how a secret is rotated and not its age', async () => {
    await storage.upsert(makeMeta({ name: 'R', createdAt: 1000, rotatedAt: 5000 }));
    const schedule = { rotationIntervalDays: 2, autoRotate: true, source: 'internal' as const };
    await storage.updateSchedule('R', schedule);
    expect(await storage.get('R')).toMatchObject({
      ...schedule,
      createdAt: 1000,
      rotatedAt: 5000,
      expiresAt: 5000 + 2 * 86400000,
    });
    await storage.updateSchedule('R', { ...schedule, rotationIntervalDays: null });
    expect((await storage.get('R'))!.expiresAt).toBeNull();
  });

  it('get returns null for non-existent key', async () => {
    expect(await storage.get('NONEXISTENT')).toBeNull();
  });
});

// ── SecretRotationManager ───────────────────────────────────────────

describe('SecretRotationManager', () => {
  let storage: RotationStorage;
  let manager: SecretRotationManager;

  beforeEach(async () => {
    await truncateAllTables();
    storage = new RotationStorage();
    manager = new SecretRotationManager(storage, {
      checkIntervalMs: 60000,
      warningDaysBeforeExpiry: 7,
    });
  });

  afterEach(() => {
    manager.stop();
  });

  it('trackSecret stores metadata', async () => {
    await manager.trackSecret(makeMeta({ name: 'TRACKED' }));
    expect(await storage.get('TRACKED')).not.toBeNull();
  });

  it('getStatus returns "ok" for non-expiring secret', async () => {
    await manager.trackSecret(makeMeta({ name: 'OK_SECRET' }));
    const statuses = await manager.getStatus();
    expect(statuses).toHaveLength(1);
    expect(statuses[0].status).toBe('ok');
  });

  it('getStatus returns "expired" for past-expiry secret', async () => {
    await manager.trackSecret(
      makeMeta({
        name: 'EXPIRED',
        expiresAt: Date.now() - 86400000,
      })
    );
    const statuses = await manager.getStatus();
    expect(statuses[0].status).toBe('expired');
  });

  it('getStatus returns "expiring_soon" when within warning window', async () => {
    await manager.trackSecret(
      makeMeta({
        name: 'EXPIRING',
        expiresAt: Date.now() + 3 * 86400000, // 3 days, warning is 7
      })
    );
    const statuses = await manager.getStatus();
    expect(statuses[0].status).toBe('expiring_soon');
    expect(statuses[0].daysUntilExpiry).toBeLessThanOrEqual(4);
  });

  it('getStatus returns "rotation_due" for overdue auto-rotate secret', async () => {
    await manager.trackSecret(
      makeMeta({
        name: 'DUE',
        autoRotate: true,
        rotationIntervalDays: 1,
        createdAt: Date.now() - 2 * 86400000, // created 2 days ago
        expiresAt: Date.now() + 86400000,
      })
    );
    const statuses = await manager.getStatus();
    expect(statuses[0].status).toBe('rotation_due');
  });

  describe('rotating', () => {
    const name = '__ROTATE_TEST__';
    const days = 86400000;
    const track = (overrides: Partial<SecretMetadata> = {}) =>
      manager.trackSecret(
        makeMeta({
          name,
          autoRotate: true,
          rotationIntervalDays: 30,
          source: 'internal',
          createdAt: Date.now() - 31 * days,
          // As the gateway sets it: a secret expires when it is due
          expiresAt: Date.now() - days,
          ...overrides,
        })
      );

    beforeEach(() => (process.env[name] = 'old-secret'));
    afterEach(() => delete process.env[name]);

    it('happens when a secret is as old as it may get', async () => {
      await track();
      expect((await manager.getStatus())[0].status).toBe('rotation_due');
      const onStore = vi.fn().mockResolvedValue(undefined);
      manager.setCallbacks({ onStore });

      await manager.checkAndRotate();
      expect(process.env[name]).toMatch(/^[\w-]{43}$/);
      expect(onStore).toHaveBeenCalledWith(name, process.env[name], expect.anything());
      const [status] = await manager.getStatus();
      expect(status).toMatchObject({ status: 'ok', daysUntilExpiry: 30 });

      await manager.checkAndRotate();
      expect(onStore).toHaveBeenCalledOnce();
    });

    it('happens once when several gateways find that it is time', async () => {
      await track();
      const stored: string[] = [];
      const onStore = async (_name: string, value: string) => {
        stored.push(value);
        await new Promise((resolve) => setTimeout(resolve, 50));
      };
      const gateways = [1, 2, 3].map(() => {
        const gateway = new SecretRotationManager(storage, {
          checkIntervalMs: 60000,
          warningDaysBeforeExpiry: 7,
        });
        gateway.setCallbacks({ onStore });
        return gateway;
      });
      await Promise.all(gateways.map((gateway) => gateway.checkAndRotate()));
      expect(stored).toHaveLength(1);
    });

    it('leaves everything as it was when the new value cannot be stored', async () => {
      await track();
      const before = await storage.get(name);
      const onError = vi.fn();
      const error = new Error('Vault is away');
      manager.setCallbacks({ onStore: () => Promise.reject(error), onError });
      await manager.checkAndRotate();
      expect(onError).toHaveBeenCalledWith(error, name);
      expect(process.env[name]).toBe('old-secret');
      expect(await storage.get(name)).toEqual(before);
    });

    it('of one secret goes on when another one fails', async () => {
      const onStore = vi.fn().mockImplementation(async (n: string) => {
        if (n === '__A__') throw new Error('no');
      });
      manager.setCallbacks({ onStore });
      await track();
      await track({ name: '__A__' });
      await manager.checkAndRotate();
      expect(process.env[name]).not.toBe('old-secret');
    });

    it('is not for the password of the administrator', async () => {
      await track({ category: 'admin', autoRotate: false });
      await expect(manager.rotateSecret(name)).rejects.toThrow('is set by the operator');
      expect(process.env[name]).toBe('old-secret');
    });
  });

  it('rotateSecret throws for untracked secret', async () => {
    await expect(manager.rotateSecret('UNKNOWN')).rejects.toThrow('Secret not tracked');
  });

  it('checkAndRotate fires onWarning for expiring external secrets', async () => {
    const onWarning = vi.fn();
    manager.setCallbacks({ onWarning });

    await manager.trackSecret(
      makeMeta({
        name: 'WARN_SECRET',
        expiresAt: Date.now() + 3 * 86400000,
      })
    );

    await manager.checkAndRotate();
    expect(onWarning).toHaveBeenCalledOnce();
  });

  it('start and stop manage interval', () => {
    manager.start();
    manager.start(); // idempotent
    manager.stop();
    manager.stop(); // idempotent
  });
});

// ── Grace period: JWT dual-key verification ─────────────────────────

describe('JWT dual-key verification (grace period)', () => {
  let authService: AuthService;
  let authStorage: AuthStorage;

  beforeEach(async () => {
    await truncateAllTables();
    authStorage = new AuthStorage();
    const auditStorage = new InMemoryAuditStorage();
    const auditChain = new AuditChain({ storage: auditStorage, signingKey: SIGNING_KEY });
    await auditChain.initialize();

    authService = new AuthService(
      {
        tokenSecret: TOKEN_SECRET,
        tokenExpirySeconds: 3600,
        refreshTokenExpirySeconds: 86400,
        adminPassword: ADMIN_PASSWORD,
      },
      {
        storage: authStorage,
        auditChain,
        rbac: new RBAC(),
        rateLimiter: new RateLimiter({ defaultWindowMs: 60000, defaultMaxRequests: 100 }),
        logger: noopLogger(),
      }
    );
  });

  it('tokens signed with old key still validate after rotation', async () => {
    // Login with original secret
    const result = await authService.login(ADMIN_PASSWORD_RAW, '127.0.0.1');
    const token = result.accessToken;

    // Rotate to new secret
    authService.updateTokenSecret('brand-new-secret-that-is-32-chars!!');

    // Old token should still validate via previousSecret
    const user = await authService.validateToken(token);
    expect(user.userId).toBe('admin');
  });

  it('after clearPreviousSecret, old tokens fail', async () => {
    const result = await authService.login(ADMIN_PASSWORD_RAW, '127.0.0.1');
    const token = result.accessToken;

    authService.updateTokenSecret('brand-new-secret-that-is-32-chars!!');
    authService.clearPreviousSecret();

    await expect(authService.validateToken(token)).rejects.toThrow('Invalid or expired token');
  });

  it('tokens of the old key are refused when no session of it can be left', async () => {
    const { accessToken } = await authService.login(ADMIN_PASSWORD_RAW, '127.0.0.1');
    const rotated = 'brand-new-secret-that-is-32-chars!!';
    authService.updateTokenSecret(rotated);
    // Also after a restart
    const day = 86400000;
    authService.keepPreviousSecret(TOKEN_SECRET, Date.now() - day + 60000);
    await authService.validateToken(accessToken);
    authService.keepPreviousSecret(TOKEN_SECRET, Date.now() - day);
    await expect(authService.validateToken(accessToken)).rejects.toThrow('Invalid or expired');
  });

  it('new tokens work after rotation', async () => {
    authService.updateTokenSecret('brand-new-secret-that-is-32-chars!!');

    const result = await authService.login(ADMIN_PASSWORD_RAW, '127.0.0.1');
    const user = await authService.validateToken(result.accessToken);
    expect(user.userId).toBe('admin');
  });
});

// ── Audit chain multi-key verification ──────────────────────────────

describe('AuditChain multi-key verification', () => {
  it('verify succeeds after signing key rotation', async () => {
    const storage = new InMemoryAuditStorage();
    const chain = new AuditChain({ storage, signingKey: SIGNING_KEY });
    await chain.initialize();

    // Record entries with original key
    await chain.record({ event: 'test_1', level: 'info', message: 'Before rotation' });
    await chain.record({ event: 'test_2', level: 'info', message: 'Before rotation 2' });

    // Rotate key (this records a rotation event signed with old key)
    const newKey = 'new-signing-key-that-is-at-least-32-characters!!';
    await chain.updateSigningKey(newKey);

    // Record entries with new key
    await chain.record({ event: 'test_3', level: 'info', message: 'After rotation' });
    await chain.record({ event: 'test_4', level: 'info', message: 'After rotation 2' });

    // Verify entire chain
    const result = await chain.verify();
    expect(result.valid).toBe(true);
    expect(result.entriesChecked).toBe(5); // 2 + 1 rotation event + 2
  });

  it('verify succeeds after multiple rotations', async () => {
    const storage = new InMemoryAuditStorage();
    const chain = new AuditChain({ storage, signingKey: SIGNING_KEY });
    await chain.initialize();

    await chain.record({ event: 'e1', level: 'info', message: 'Key 1' });

    const key2 = 'second-signing-key-at-least-32-characters!!';
    await chain.updateSigningKey(key2);
    await chain.record({ event: 'e2', level: 'info', message: 'Key 2' });

    const key3 = 'third-signing-key-at-least-32-characters!!!';
    await chain.updateSigningKey(key3);
    await chain.record({ event: 'e3', level: 'info', message: 'Key 3' });

    const result = await chain.verify();
    expect(result.valid).toBe(true);
    expect(result.entriesChecked).toBe(5); // e1, rot1, e2, rot2, e3
  });
});
