/**
 * What a start of the gateway does with the secrets of earlier starts: in Vault, in
 * the keyring, in its encrypted file and in the database. Vault and the keyring are stand-ins that tell, as
 * the real ones do, "there is none" from "you cannot read it".
 */

import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigSchema } from '@secureyeoman/shared';
import type { AuditChain } from '../logging/audit-chain.js';
import { createNoopLogger } from '../logging/logger.js';
import type { AuthService } from '../security/auth.js';
import { createAutoSecret, loadAutoSecret } from '../security/auto-secret-store.js';
import { getDataSecret } from '../security/token-encryption.js';
import { getPool } from '../storage/pg-pool.js';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../test-setup.js';
import { SecurityModule } from './security-module.js';

const TOKEN_SECRET = 'SECUREYEOMAN_TOKEN_SECRET';
const OWN = [
  TOKEN_SECRET,
  'SECUREYEOMAN_SIGNING_KEY',
  'SECUREYEOMAN_ENCRYPTION_KEY',
  'SECUREYEOMAN_WEBHOOK_SECRET',
];
const API_KEY = 'ANTHROPIC_API_KEY';
const savedEnv = { ...process.env };

/** A KV v2 store: the versions of each secret, of which the last one counts. */
const vault = new Map<string, Record<string, unknown>[]>();
let vaultStatus = 200;
let vaultServer: Server;
let address: string;

function serveVault(): Server {
  return createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const answer = (status: number, json: object) => {
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(json));
      };
      if (vaultStatus !== 200) return answer(vaultStatus, { errors: ['permission denied'] });
      const name = req.url!.replace('/v1/secret/data/', '');
      const versions = vault.get(name) ?? [];
      if (req.method === 'GET') {
        if (versions.length === 0) return answer(404, { errors: [] });
        return answer(200, { data: { data: versions.at(-1) } });
      }
      const { data, options } = JSON.parse(body);
      if (options?.cas !== undefined && options.cas !== versions.length) {
        return answer(400, { errors: ['check-and-set parameter did not match'] });
      }
      vault.set(name, [...versions, data]);
      return answer(200, {});
    });
  });
}

/** Starts a gateway in a process that has only `env`; the secrets it then works with. */
async function start(security: object, env: Record<string, string> = {}, core: object = {}) {
  for (const name of [...OWN, API_KEY]) delete process.env[name];
  Object.assign(process.env, env);
  const module = new SecurityModule();
  await module.init({
    config: ConfigSchema.parse({ security, core }),
    logger: createNoopLogger(),
  });
  await module.initEarly();
  await module.initCore();
  return { module, secrets: OWN.map((name) => process.env[name]) };
}

/** A start with Vault. */
const startWithVault = (env = {}, options = {}, security = {}) =>
  start({ secretBackend: 'vault', vault: { address, ...options }, ...security }, env);

const inVault = () => OWN.map((name) => vault.get(name)?.map(({ value }) => value));
const inDb = () => Promise.all(OWN.map((name) => loadAutoSecret(name)));

beforeAll(async () => {
  await setupTestDb();
  vaultServer = serveVault();
  await new Promise<void>((resolve) => vaultServer.listen(0, '127.0.0.1', resolve));
  address = `http://127.0.0.1:${(vaultServer.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await truncateAllTables();
  vault.clear();
  vaultStatus = 200;
  process.env.SECUREYEOMAN_ADMIN_PASSWORD = 'an admin password';
  process.env.VAULT_ROLE_ID = '';
  process.env.VAULT_TOKEN = 'a token';
});

afterEach(() => {
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, savedEnv);
});

afterAll(async () => {
  await new Promise((resolve) => vaultServer?.close(resolve));
  await teardownTestDb();
});

describe('secrets in Vault', () => {
  const withToken = { tokenEnv: 'VAULT_TOKEN' };
  const restart = (env = {}, options = {}) => startWithVault(env, { ...withToken, ...options });

  it('are generated once, and every start goes on with them', async () => {
    const { secrets } = await restart();
    expect(new Set(secrets).size).toBe(4);
    expect(inVault()).toEqual(secrets.map((secret) => [secret]));
    expect(await inDb()).toEqual(secrets);

    expect((await restart()).secrets).toEqual(secrets);
    expect(inVault()).toEqual(secrets.map((secret) => [secret]));
  });

  it('that somebody put there are used', async () => {
    for (const name of [...OWN, API_KEY]) vault.set(name, [{ value: `set ${name}` }]);
    const { secrets } = await restart();
    expect(secrets).toEqual(OWN.map((name) => `set ${name}`));
    expect(process.env[API_KEY]).toBe(`set ${API_KEY}`);
    expect(inVault()).toEqual(secrets.map((secret) => [secret]));
  });

  it('that somebody changed are used, and the old ones kept in the database', async () => {
    const old = (await restart()).secrets[0];
    vault.get(TOKEN_SECRET)!.push({ value: 'changed' });
    expect((await restart()).secrets[0]).toBe('changed');
    expect(vault.get(TOKEN_SECRET)).toHaveLength(2);
    expect(await loadAutoSecret(TOKEN_SECRET)).toBe('changed');
    expect(await loadAutoSecret(`${TOKEN_SECRET}.previous`)).toBe(old);
    // Stored data was encrypted with it
    expect(getDataSecret()).toBe(old);
  });

  it.each([403, 503])('are not replaced when Vault answers %i', async (status) => {
    const { secrets } = await restart();
    vaultStatus = status;
    // The database stands in
    expect((await restart()).secrets).toEqual(secrets);
    vaultStatus = 200;
    expect(inVault()).toEqual(secrets.map((secret) => [secret]));
  });

  it('are not replaced when nobody knows them', async () => {
    vault.set(TOKEN_SECRET, [{ value: 'theirs' }]);
    vaultStatus = 403;
    const { secrets } = await restart();
    expect(secrets[0]).toMatch(/^[\w-]{43}$/);
    vaultStatus = 200;
    expect(inVault()).toEqual([['theirs'], undefined, undefined, undefined]);
    expect((await restart()).secrets[0]).toBe('theirs');
  });

  it('are not replaced when they are not kept as the gateway keeps them', async () => {
    vault.set(TOKEN_SECRET, [{ password: 'theirs' }]);
    await restart();
    expect(vault.get(TOKEN_SECRET)).toEqual([{ password: 'theirs' }]);
  });

  it('are not replaced by those of the environment', async () => {
    vault.set(TOKEN_SECRET, [{ value: 'theirs' }]);
    expect((await restart({ [TOKEN_SECRET]: 'mine' })).secrets[0]).toBe('mine');
    expect(vault.get(TOKEN_SECRET)).toEqual([{ value: 'theirs' }]);
  });

  it('are used when the environment has only an empty variable for them', async () => {
    // As the Helm chart passes on what nobody has set
    vault.set(TOKEN_SECRET, [{ value: 'theirs' }]);
    expect((await restart({ [TOKEN_SECRET]: '' })).secrets[0]).toBe('theirs');
    expect(vault.get(TOKEN_SECRET)).toEqual([{ value: 'theirs' }]);
  });

  it('come back from the database when Vault has lost them', async () => {
    const { secrets } = await restart();
    vault.clear();
    expect((await restart()).secrets).toEqual(secrets);
    expect(inVault()).toEqual(secrets.map((secret) => [secret]));
  });

  it('end the start when they cannot be read and nothing may stand in', async () => {
    vaultStatus = 503;
    await expect(restart({}, { fallback: false })).rejects.toThrow('failed (503)');
    vaultStatus = 200;
    expect(vault.size).toBe(0);
  });

  it('stay as they were rotated, and are rotated again', async () => {
    const rotating = async () => {
      const security = { rotation: { enabled: true } };
      const { module, secrets } = await startWithVault({}, withToken, security);
      await module.initPostAuth({
        authService: {
          updateTokenSecret: vi.fn(),
          keepPreviousSecret: vi.fn(),
          setRotatedSecretFinder: vi.fn(),
        } as unknown as AuthService,
        auditChain: {} as unknown as AuditChain,
      });
      const rotation = module.getRotationManager()!;
      rotation.stop();
      return { rotation, secret: secrets[0] };
    };
    const tracked = async () => {
      const { rows } = await getPool().query(
        'SELECT * FROM rotation.secret_metadata WHERE name = $1',
        [TOKEN_SECRET]
      );
      return rows[0];
    };

    const { rotation } = await rotating();
    const rotated = await rotation.rotateSecret(TOKEN_SECRET);
    const before = await tracked();
    expect(before).toMatchObject({ source: 'internal', auto_rotate: true });
    expect(before.rotated_at).not.toBeNull();

    expect((await rotating()).secret).toBe(rotated);
    expect(await tracked()).toEqual(before);

    vaultStatus = 503;
    expect((await rotating()).secret).toBe(rotated);
    expect(await tracked()).toEqual(before);
  });
});

describe('secrets in the environment', () => {
  it('that the gateway generated come back from the database', async () => {
    const { secrets } = await start({ secretBackend: 'env' });
    expect((await start({ secretBackend: 'env' })).secrets).toEqual(secrets);
  });

  it('are the same for gateways that start at once', async () => {
    const generated = ['a', 'b', 'c'];
    const secrets = await Promise.all(generated.map((s) => createAutoSecret(TOKEN_SECRET, s)));
    expect(new Set(secrets).size).toBe(1);
    expect(await loadAutoSecret(TOKEN_SECRET)).toBe(secrets[0]);
  });
});

describe('secrets in the encrypted file', () => {
  const ENCRYPTION_KEY = 'SECUREYEOMAN_ENCRYPTION_KEY';
  const key = 'a key of the operator';
  let dataDir: string;
  const restart = (encryptionKey?: string) =>
    start(
      { secretBackend: 'file' },
      encryptionKey === undefined ? {} : { [ENCRYPTION_KEY]: encryptionKey },
      { dataDir }
    );

  beforeEach(() => (dataDir = mkdtempSync(join(tmpdir(), 'sy-secrets-'))));
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it('are there after a restart, and not readable in the file', async () => {
    const { module, secrets } = await restart(key);
    await module.getSecretsManager()!.set(API_KEY, 'stored over the dashboard');
    expect(readFileSync(join(dataDir, 'secrets.enc'), 'latin1')).not.toContain('dashboard');

    // Also with another database
    await getPool().query('DELETE FROM internal.auto_secrets');
    const next = await restart(key);
    expect(next.secrets).toEqual(secrets);
    expect(process.env[API_KEY]).toBe('stored over the dashboard');
    expect(await next.module.getSecretsManager()!.keys()).toContain(API_KEY);
  });

  it.each([undefined, '', 'too short'])('end the start with the key %j', async (wrong) => {
    await expect(restart(wrong)).rejects.toThrow(`with ${ENCRYPTION_KEY}: set it to 16 characters`);
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it('end the start with another key than the one they were stored with', async () => {
    await restart(key);
    await expect(restart('another key of the operator')).rejects.toThrow('Check master key');
  });
});

describe.runIf(process.platform === 'linux')('secrets in the keyring', () => {
  let dir: string;
  const restart = (env = {}) => start({ secretBackend: 'keyring' }, env);
  const inKeyring = () =>
    OWN.map((name) => {
      const file = join(dir, 'secrets', name);
      return readdirSync(join(dir, 'secrets')).includes(name) ? readFileSync(file, 'utf8') : null;
    });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sy-keyring-'));
    // secret-tool <lookup|store> [--label=…] service secureyeoman name <name>
    const tool = `#!/bin/sh
mkdir -p ${dir}/secrets
for name; do :; done
if [ "$1" = store ]; then cat > ${dir}/secrets/$name; exit; fi
if [ -e ${dir}/locked ]; then echo 'Cannot get secret of a locked object' >&2; exit 1; fi
cat ${dir}/secrets/$name 2>/dev/null || exit 1
`;
    writeFileSync(join(dir, 'secret-tool'), tool);
    chmodSync(join(dir, 'secret-tool'), 0o755);
    process.env.PATH = dir + delimiter + process.env.PATH;
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('are generated once, and every start goes on with them', async () => {
    const { secrets } = await restart();
    expect(inKeyring()).toEqual(secrets);
    expect((await restart()).secrets).toEqual(secrets);

    // A gateway with another database has the keyring in common
    await getPool().query('DELETE FROM internal.auto_secrets');
    expect((await restart()).secrets).toEqual(secrets);
  });

  it('are not replaced by those of the database', async () => {
    const { secrets } = await restart();
    writeFileSync(join(dir, 'secrets', TOKEN_SECRET), 'theirs');
    expect((await restart()).secrets).toEqual(secrets);
    expect(inKeyring()).toEqual(['theirs', ...secrets.slice(1)]);
  });

  it.each([
    ['', {}],
    [', also when the environment has an empty variable', { [TOKEN_SECRET]: '' }],
  ])('are not replaced when the keyring is locked%s', async (_name, env) => {
    await restart();
    writeFileSync(join(dir, 'secrets', TOKEN_SECRET), 'theirs');
    await getPool().query('DELETE FROM internal.auto_secrets');
    writeFileSync(join(dir, 'locked'), '');
    expect((await restart(env)).secrets[0]).toMatch(/^[\w-]{43}$/);
    expect(inKeyring()[0]).toBe('theirs');
  });
});
