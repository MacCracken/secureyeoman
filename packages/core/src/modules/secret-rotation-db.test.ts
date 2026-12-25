/**
 * What a rotation of the gateway's own secrets does to everybody who works with them:
 * sessions, stored data and the audit chain, on several gateways and after a restart.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigSchema } from '@secureyeoman/shared';
import { createNoopLogger } from '../logging/logger.js';
import { loadAutoSecret } from '../security/auto-secret-store.js';
import { decryptToken, encryptToken } from '../security/token-encryption.js';
import type { VaultBackend } from '../security/vault-backend.js';
import { SecretsManager } from '../security/secrets-manager.js';
import { getPool } from '../storage/pg-pool.js';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../test-setup.js';
import { AuditModule } from './audit-module.js';
import { AuthModule } from './auth-module.js';
import { SecurityModule } from './security-module.js';

const TOKEN_SECRET = 'SECUREYEOMAN_TOKEN_SECRET';
const SIGNING_KEY = 'SECUREYEOMAN_SIGNING_KEY';
const OWN = [
  TOKEN_SECRET,
  SIGNING_KEY,
  'SECUREYEOMAN_ENCRYPTION_KEY',
  'SECUREYEOMAN_WEBHOOK_SECRET',
];
const PASSWORD = 'the password of the administrator';
const DAY = 86_400_000;
const savedEnv = { ...process.env };

const running: { cleanup(): Promise<void> }[] = [];

/** Starts what a gateway has of all this, in a process that has only `env`. */
async function start(env: Record<string, string> = {}, rotation: object = {}) {
  for (const name of OWN) delete process.env[name];
  Object.assign(process.env, env);
  const ctx = {
    config: ConfigSchema.parse({
      security: { secretBackend: 'env', rotation: { enabled: true, ...rotation } },
    }),
    logger: createNoopLogger(),
  };
  const security = new SecurityModule();
  await security.init(ctx);
  await security.initEarly();
  await security.initCore();
  const audit = new AuditModule({});
  await audit.init(ctx);
  const auth = new AuthModule({
    auditChain: audit.getAuditChain()!,
    rbac: security.getRBAC()!,
    rateLimiter: security.getRateLimiter()!,
  });
  await auth.init(ctx);
  const deps = { authService: auth.getAuthService()!, auditChain: audit.getAuditChain()! };
  await security.initPostAuth(deps);
  running.push(security, audit);
  return { ...deps, security, audit, rotation: security.getRotationManager()! };
}

const age = (name: string, days: number) =>
  getPool().query(
    `UPDATE rotation.secret_metadata SET created_at = created_at - $2, rotated_at = rotated_at - $2,
       expires_at = expires_at - $2 WHERE name = $1`,
    [name, days * DAY]
  );

const signatures = async () =>
  (await getPool().query('SELECT id, integrity_signature FROM audit.entries ORDER BY seq')).rows;

beforeAll(setupTestDb);
afterAll(teardownTestDb);

beforeEach(async () => {
  await truncateAllTables();
  process.env.SECUREYEOMAN_ADMIN_PASSWORD = PASSWORD;
  delete process.env.SECUREYEOMAN_TOKEN_ENCRYPTION_KEY;
});

afterEach(async () => {
  for (const module of running.splice(0)) await module.cleanup();
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, savedEnv);
});

describe('a secret that is due', () => {
  it('is rotated at the configured age, and lasts as long again', async () => {
    const intervals = { tokenRotationIntervalDays: 10, signingKeyRotationIntervalDays: 20 };
    const { rotation } = await start({}, intervals);
    const first = OWN.map((name) => process.env[name]);

    await age(TOKEN_SECRET, 9);
    await age(SIGNING_KEY, 19);
    await rotation.checkAndRotate();
    expect(OWN.map((name) => process.env[name])).toEqual(first);

    await age(TOKEN_SECRET, 1);
    await age(SIGNING_KEY, 1);
    await rotation.checkAndRotate();
    const rotated = OWN.map((name) => process.env[name]);
    expect(rotated.map((secret, i) => secret === first[i])).toEqual([false, false, true, true]);
    const statuses = await rotation.getStatus();
    expect(statuses.find((s) => s.name === TOKEN_SECRET)).toMatchObject({
      status: 'ok',
      daysUntilExpiry: 10,
    });

    // A restart is no rotation, and does not make it younger or older
    await age(TOKEN_SECRET, 4);
    const next = await start({}, { ...intervals, tokenRotationIntervalDays: 12 });
    expect(OWN.map((name) => process.env[name])).toEqual(rotated);
    const [token] = (await next.rotation.getStatus()).filter((s) => s.name === TOKEN_SECRET);
    expect(token).toMatchObject({ status: 'ok', daysUntilExpiry: 8, autoRotate: true });
  });

  it('is left alone when an operator has set it, also after they no longer do', async () => {
    const theirs = 'a token secret that an operator has set';
    await start({ [TOKEN_SECRET]: theirs });
    const { rotation } = await start();
    await age(TOKEN_SECRET, 1000);
    await rotation.checkAndRotate();
    expect(process.env[TOKEN_SECRET]).toBe(theirs);
    expect((await rotation.getStatus()).find((s) => s.name === TOKEN_SECRET)).toMatchObject({
      status: 'ok',
      source: 'external',
    });
  });

  it('is replaced nowhere when Vault does not take it, or has another one', async () => {
    const { security, rotation } = await start();
    const before = process.env[TOKEN_SECRET]!;
    const vault = {
      get: vi.fn().mockResolvedValue('from somebody else'),
      set: vi.fn().mockRejectedValue(new Error('permission denied')),
    };
    const internals = security as unknown as {
      secretsManager: SecretsManager;
      config: { security: { secretBackend: string } };
    };
    internals.config.security.secretBackend = 'vault';
    internals.secretsManager = new SecretsManager({
      backend: 'vault',
      _vaultBackend: vault as unknown as VaultBackend,
    });
    await internals.secretsManager.initialize();

    await expect(rotation.rotateSecret(TOKEN_SECRET)).rejects.toThrow('is not the one in use');
    expect(vault.set).not.toHaveBeenCalled();
    vault.get.mockResolvedValue(before);
    await expect(rotation.rotateSecret(TOKEN_SECRET)).rejects.toThrow('permission denied');

    expect(process.env[TOKEN_SECRET]).toBe(before);
    expect(await loadAutoSecret(TOKEN_SECRET)).toBe(before);
    expect(await loadAutoSecret(`${TOKEN_SECRET}.previous`)).toBeUndefined();
  });

  it('is nowhere in the database in the clear', async () => {
    const { rotation } = await start();
    const secrets = OWN.map((name) => process.env[name]!);
    for (const name of OWN) await rotation.rotateSecret(name);
    secrets.push(...OWN.map((name) => process.env[name]!));
    const { rows } = await getPool().query(
      'SELECT value FROM internal.auto_secrets UNION ALL SELECT value FROM rotation.previous_values'
    );
    for (const { value } of rows) expect(secrets).not.toContain(value);
  });
});

describe('after the token secret was rotated', () => {
  it('sessions go on, also after a restart, and end a day later', async () => {
    const { authService, rotation } = await start();
    const session = await authService.login(PASSWORD, '127.0.0.1');
    await rotation.rotateSecret(TOKEN_SECRET);
    await expect(authService.validateToken(session.accessToken)).resolves.toBeDefined();

    const { authService: restarted } = await start();
    await expect(restarted.validateToken(session.accessToken)).resolves.toBeDefined();
    const next = await restarted.refresh(session.refreshToken);

    await age(TOKEN_SECRET, 1);
    const { authService: later } = await start();
    await expect(later.validateToken(session.accessToken)).rejects.toThrow('Invalid or expired');
    await expect(later.validateToken(next.accessToken)).resolves.toBeDefined();
  });

  it('what was encrypted before can be read, also after a second rotation', async () => {
    const { rotation } = await start();
    const before = encryptToken('an OAuth token');
    await rotation.rotateSecret(TOKEN_SECRET);
    const between = encryptToken('a second one');
    expect(decryptToken(before)).toBe('an OAuth token');

    const { rotation: restarted } = await start();
    await restarted.rotateSecret(TOKEN_SECRET);
    await start();
    expect(decryptToken(before)).toBe('an OAuth token');
    expect(decryptToken(between)).toBe('a second one');
  });

  it('other gateways take the sessions of the one that did it, and go on with its secret', async () => {
    const a = await start();
    const b = await start();
    const secret = a.authService.getTokenSecret();
    const old = await b.authService.login(PASSWORD, '127.0.0.1');
    await a.rotation.rotateSecret(TOKEN_SECRET);
    const { accessToken } = await a.authService.login(PASSWORD, '127.0.0.1');

    await expect(b.authService.validateToken(accessToken)).resolves.toBeDefined();
    expect(b.authService.getTokenSecret()).toBe(a.authService.getTokenSecret());
    expect(b.authService.getTokenSecret()).not.toBe(secret);
    for (const { authService } of [a, b]) {
      await expect(authService.validateToken(old.accessToken)).resolves.toBeDefined();
    }
  });

  it('tokens that nobody has signed make a gateway look in the database once a second', async () => {
    const { authService } = await start();
    const query = vi.spyOn(getPool(), 'query');
    for (let i = 0; i < 20; i++) {
      await expect(authService.validateToken(`forged.${i}.token`)).rejects.toThrow('Invalid');
    }
    const looks = query.mock.calls.filter(([sql]) => sql.includes('auto_secrets'));
    query.mockRestore();
    expect(looks.length).toBeGreaterThan(0);
    expect(looks.length).toBeLessThan(5);
  });
});

describe('after the audit signing key was rotated', () => {
  it('the chain is valid, and a restart does not sign it again', async () => {
    const { auditChain, rotation } = await start();
    const record = (event: string) => auditChain.record({ event, level: 'info', message: event });
    await record('first key');
    await rotation.rotateSecret(SIGNING_KEY);
    await record('second key');
    await rotation.rotateSecret(SIGNING_KEY);
    await record('third key');
    const before = await signatures();
    expect(before).toHaveLength(5);

    const { audit } = await start();
    expect(await audit.verifyAuditChain()).toMatchObject({ valid: true, entriesChecked: 5 });
    expect(await signatures()).toEqual(before);
  });

  it('a gateway that did not do it signs with the new key from its next check on', async () => {
    const a = await start();
    const b = await start();
    await b.auditChain.record({ event: 'b', level: 'info', message: 'before' });
    await a.rotation.rotateSecret(SIGNING_KEY);
    await b.rotation.checkAndRotate();
    const { signingKey } = b.auditChain as unknown as { signingKey: string };
    expect(signingKey).toBe(process.env[SIGNING_KEY]);
    expect(signingKey).toBe(await loadAutoSecret(SIGNING_KEY));
  });
});
