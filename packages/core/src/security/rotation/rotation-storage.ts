/**
 * Rotation Storage — PostgreSQL-backed metadata of the secrets that are rotated.
 */

import type pg from 'pg';
import { PgBaseStorage } from '../../storage/pg-base.js';
import type { SecretMetadata } from './types.js';

export class RotationStorage extends PgBaseStorage {
  constructor() {
    super();
  }

  async upsert(meta: SecretMetadata): Promise<void> {
    await this.query(
      `INSERT INTO rotation.secret_metadata
         (name, created_at, expires_at, rotated_at, rotation_interval_days, auto_rotate, source, category)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (name) DO UPDATE SET
         created_at = $2,
         expires_at = $3,
         rotated_at = $4,
         rotation_interval_days = $5,
         auto_rotate = $6,
         source = $7,
         category = $8`,
      [
        meta.name,
        meta.createdAt,
        meta.expiresAt,
        meta.rotatedAt,
        meta.rotationIntervalDays,
        meta.autoRotate,
        meta.source,
        meta.category,
      ]
    );
  }

  async get(name: string): Promise<SecretMetadata | null> {
    const row = await this.queryOne('SELECT * FROM rotation.secret_metadata WHERE name = $1', [
      name,
    ]);
    return row ? this.rowToMeta(row) : null;
  }

  async getAll(): Promise<SecretMetadata[]> {
    const rows = await this.queryMany('SELECT * FROM rotation.secret_metadata ORDER BY name');
    return rows.map((r) => this.rowToMeta(r));
  }

  /** Changes how a tracked secret is rotated; it keeps its age. */
  async updateSchedule(
    name: string,
    schedule: Pick<SecretMetadata, 'rotationIntervalDays' | 'autoRotate' | 'source'>
  ): Promise<void> {
    await this.query(
      `UPDATE rotation.secret_metadata SET
         rotation_interval_days = $2::integer,
         expires_at = COALESCE(rotated_at, created_at) + $2::bigint * 86400000,
         auto_rotate = $3,
         source = $4
       WHERE name = $1`,
      [name, schedule.rotationIntervalDays, schedule.autoRotate, schedule.source]
    );
  }

  /**
   * Runs `rotate` while no other gateway on this database can rotate the same secret, and
   * keeps the dates it returns. False when it returned none. When it throws, nothing that
   * it wrote with its connection stays.
   */
  async rotate(
    name: string,
    rotate: (
      meta: SecretMetadata,
      db: pg.PoolClient
    ) => Promise<{ rotatedAt: number; expiresAt: number | null } | null>
  ): Promise<boolean> {
    return this.withTransaction(async (db) => {
      const { rows } = await db.query(
        'SELECT * FROM rotation.secret_metadata WHERE name = $1 FOR UPDATE',
        [name]
      );
      if (!rows[0]) throw new Error(`Secret not tracked: ${name}`);
      const dates = await rotate(this.rowToMeta(rows[0]), db);
      if (!dates) return false;
      await db.query(
        'UPDATE rotation.secret_metadata SET rotated_at = $1, expires_at = $2 WHERE name = $3',
        [dates.rotatedAt, dates.expiresAt, name]
      );
      return true;
    });
  }

  private rowToMeta(row: Record<string, unknown>): SecretMetadata {
    return {
      name: row.name as string,
      createdAt: row.created_at as number,
      expiresAt: (row.expires_at as number) ?? null,
      rotatedAt: (row.rotated_at as number) ?? null,
      rotationIntervalDays: (row.rotation_interval_days as number) ?? null,
      autoRotate: row.auto_rotate as boolean,
      source: row.source as 'internal' | 'external',
      category: row.category as SecretMetadata['category'],
    };
  }
}
