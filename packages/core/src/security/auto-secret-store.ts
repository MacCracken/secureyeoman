/**
 * AutoSecretStore — persists auto-generated cryptographic secrets to PostgreSQL
 * so they survive container restarts without environment variables.
 *
 * Values are encrypted at rest using AES-256-GCM keyed by the admin password
 * (the one env var that is always present). This avoids a chicken-and-egg
 * problem since the encryption key itself is one of the secrets being stored.
 *
 * Uses the `internal.auto_secrets` table (migration 021).
 */

import type pg from 'pg';
import { getPool } from '../storage/pg-pool.js';
import { encryptValue, decryptValue } from './secrets.js';

function getEncKey(): string {
  const adminPass = process.env.SECUREYEOMAN_ADMIN_PASSWORD;
  if (!adminPass) {
    throw new Error('SECUREYEOMAN_ADMIN_PASSWORD is required for auto-secret encryption');
  }
  return adminPass;
}

/** The pool, or the connection of a transaction. */
type Db = Pick<pg.PoolClient, 'query'>;

/** What was decrypted last: that takes far longer than to see that a value is the same. */
const decrypted = new Map<string, { stored: string; key: string; value: string }>();

/** Load and decrypt a secret from DB. Returns undefined if not found. */
export async function loadAutoSecret(
  name: string,
  db: Db = getPool()
): Promise<string | undefined> {
  const { rows } = await db.query<{ value: string }>(
    'SELECT value FROM internal.auto_secrets WHERE name = $1',
    [name]
  );
  const stored = rows[0]?.value;
  if (!stored) return undefined;
  const key = getEncKey();
  const last = decrypted.get(name);
  if (last?.stored === stored && last.key === key) return last.value;
  const value = decryptValue(stored, key);
  decrypted.set(name, { stored, key, value });
  return value;
}

/**
 * Encrypt and persist a secret to DB (upsert). The value it replaces is kept under
 * `<name>.previous`.
 */
export async function saveAutoSecret(
  name: string,
  value: string,
  db: Db = getPool()
): Promise<void> {
  const encrypted = encryptValue(value, getEncKey());
  await db.query(
    `WITH previous AS (
       INSERT INTO internal.auto_secrets (name, value)
       SELECT name || '.previous', value FROM internal.auto_secrets WHERE name = $1
       ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
     )
     INSERT INTO internal.auto_secrets (name, value)
     VALUES ($1, $2)
     ON CONFLICT (name) DO UPDATE SET value = $2, updated_at = now()`,
    [name, encrypted]
  );
}

/**
 * Persist a secret unless the DB has it. Returns what the DB has now: of several
 * gateways that start at once, all go on with the secret of the first.
 */
export async function createAutoSecret(
  name: string,
  value: string,
  db: Db = getPool()
): Promise<string> {
  await db.query(
    `INSERT INTO internal.auto_secrets (name, value) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [name, encryptValue(value, getEncKey())]
  );
  return (await loadAutoSecret(name, db)) ?? value;
}

/** The name for what was encrypted with the first value of a secret that changes. */
export const dataSecretName = (name: string): string => `${name}.data`;

const retiredPrefix = (name: string): string => `${name}.retired.`;

/** Keep a value of `name` that is replaced now, for as long as the DB is there. */
export async function retireAutoSecret(name: string, value: string, db?: Db): Promise<void> {
  await createAutoSecret(`${retiredPrefix(name)}${Date.now()}`, value, db);
}

/** The values kept by retireAutoSecret(), oldest first. */
export async function loadRetiredSecrets(name: string): Promise<string[]> {
  const { rows } = await getPool().query<{ name: string }>(
    'SELECT name FROM internal.auto_secrets WHERE starts_with(name, $1) ORDER BY name',
    [retiredPrefix(name)]
  );
  const values: string[] = [];
  for (const row of rows) values.push((await loadAutoSecret(row.name))!);
  return values;
}
