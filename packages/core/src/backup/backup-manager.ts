/**
 * BackupManager — orchestrates pg_dump / pg_restore and manages backup metadata.
 */

import { promises as fs, createReadStream, lstatSync } from 'node:fs';
import type { ReadStream } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { BackupStorage, BackupRecord } from './backup-storage.js';
import { uuidv7 } from '../utils/crypto.js';
import type { SecureLogger } from '../logging/logger.js';
import { toErrorMessage } from '../utils/errors.js';
import { buildSafeEnv } from '../utils/process-env.js';

export interface DbConfig {
  host: string;
  port: number;
  user: string;
  password?: string;
  database: string;
}

export interface BackupManagerDeps {
  storage: BackupStorage;
  dataDir: string;
  dbConfig: DbConfig;
  logger: SecureLogger;
}

class ExitError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly stderr: string
  ) {
    super(message);
  }
}

/**
 * What `pg_restore --clean` stumbles over although the data is back: a schema or an
 * extension that something newer than the backup uses, and an extension of another
 * user. They are there already and stay.
 */
const HARMLESS_RESTORE_ERROR =
  /^pg_restore: error: could not execute query: ERROR: {2}(cannot drop (?:schema|extension) .+ because other objects depend on it|schema ".+" already exists|must be owner of extension .+)$/;

/** The messages of a restore whose errors are all harmless; undefined for a failed one. */
function harmlessRestoreErrors(err: unknown): string[] | undefined {
  if (!(err instanceof ExitError) || err.code !== 1) return undefined;
  const messages: string[] = [];
  for (const line of err.stderr.split('\n')) {
    if (!line.startsWith('pg_restore: error: ')) continue;
    const message = HARMLESS_RESTORE_ERROR.exec(line)?.[1];
    if (!message) return undefined;
    messages.push(message);
  }
  // It writes this at the end only, so not when it gave up
  const ignored = /^pg_restore: warning: errors ignored on restore: (\d+)$/m.exec(err.stderr);
  return ignored && Number(ignored[1]) === messages.length ? messages : undefined;
}

function spawnAsync(
  cmd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const child = spawn(cmd, args, { env: opts.env });
    child.stdout?.on('data', (d: Buffer) => chunks.push(d));
    child.stderr?.on('data', (d: Buffer) => errChunks.push(d));
    child.on('close', (code) => {
      const stdout = Buffer.concat(chunks).toString();
      const stderr = Buffer.concat(errChunks).toString();
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new ExitError(`${cmd} exited with code ${code}: ${stderr}`, code, stderr));
      }
    });
    child.on('error', reject);
  });
}

export class BackupManager {
  private readonly storage: BackupStorage;
  private readonly dataDir: string;
  private readonly dbConfig: DbConfig;
  private readonly logger: SecureLogger;

  constructor(deps: BackupManagerDeps) {
    this.storage = deps.storage;
    this.dataDir = deps.dataDir;
    this.dbConfig = deps.dbConfig;
    this.logger = deps.logger;
  }

  async createBackup(label: string, createdBy: string): Promise<BackupRecord> {
    const id = uuidv7();
    const backupDir = path.join(this.dataDir, 'backups');
    const filePath = path.join(backupDir, `backup-${id}.pgdump`);

    await fs.mkdir(backupDir, { recursive: true });

    const record = await this.storage.create({
      id,
      label,
      status: 'running',
      createdBy,
      createdAt: Date.now(),
    });

    // Spawn pg_dump non-blocking
    setImmediate(() => {
      void this._runPgDump(id, filePath);
    });

    return record;
  }

  private async _runPgDump(id: string, filePath: string): Promise<void> {
    try {
      const env: NodeJS.ProcessEnv = { ...buildSafeEnv() };
      if (this.dbConfig.password) {
        env.PGPASSWORD = this.dbConfig.password;
      }

      await spawnAsync(
        'pg_dump',
        [
          '-h',
          this.dbConfig.host,
          '-p',
          String(this.dbConfig.port),
          '-U',
          this.dbConfig.user,
          '-d',
          this.dbConfig.database,
          '--format=custom',
          '--no-password',
          '-f',
          filePath,
        ],
        { env }
      );

      const stat = await fs.stat(filePath);
      await this.storage.update(id, {
        status: 'completed',
        sizeBytes: stat.size,
        filePath,
        completedAt: Date.now(),
      });
      this.logger.info({ id, sizeBytes: stat.size }, 'Backup completed');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.storage.update(id, { status: 'failed', error: msg });
      this.logger.error({ id, error: msg }, 'Backup failed');
    }
  }

  /** Returns what pg_restore could not replace, none of which is data of the backup. */
  async restoreBackup(id: string): Promise<string[]> {
    const rec = await this.storage.getById(id);
    if (!rec) throw new Error('Backup not found');
    if (!rec.filePath) throw new Error('Backup file path missing');
    if (rec.status !== 'completed') throw new Error('Backup is not in completed state');

    // In English, for harmlessRestoreErrors()
    const env: NodeJS.ProcessEnv = { ...buildSafeEnv(), LC_ALL: 'C' };
    if (this.dbConfig.password) {
      env.PGPASSWORD = this.dbConfig.password;
    }

    const kept = await spawnAsync(
      'pg_restore',
      [
        '-h',
        this.dbConfig.host,
        '-p',
        String(this.dbConfig.port),
        '-U',
        this.dbConfig.user,
        '-d',
        this.dbConfig.database,
        '--clean',
        '--if-exists',
        '--no-password',
        rec.filePath,
      ],
      { env }
    )
      .then(
        () => [],
        (err: unknown) => {
          const harmless = harmlessRestoreErrors(err);
          if (harmless) return harmless;
          // The answer to the request does not say why
          this.logger.error({ id, error: toErrorMessage(err) }, 'Restore failed');
          throw err;
        }
      )
      .finally(() => this.keepRecord(rec));

    this.logger.info({ id, kept }, 'Restore completed');
    return kept;
  }

  /**
   * The dump was taken while the backup ran, and so has its record without the file. The
   * same backup could not be restored again, not even after an attempt that failed.
   */
  private async keepRecord(rec: BackupRecord): Promise<void> {
    try {
      await this.storage.update(rec.id, {
        status: rec.status,
        ...(rec.filePath !== null && { filePath: rec.filePath }),
        ...(rec.sizeBytes !== null && { sizeBytes: rec.sizeBytes }),
        ...(rec.completedAt !== null && { completedAt: rec.completedAt }),
      });
    } catch (err) {
      this.logger.warn(
        { id: rec.id, error: toErrorMessage(err) },
        'The record of the restored backup could not be written'
      );
    }
  }

  async getDownloadStream(id: string): Promise<{ stream: ReadStream; sizeBytes: number }> {
    const rec = await this.storage.getById(id);
    if (!rec) throw new Error('Backup not found');
    if (!rec.filePath) throw new Error('Backup file not found');
    if (rec.status !== 'completed') throw new Error('Backup is not complete');
    const stat = lstatSync(rec.filePath);
    if (stat.isSymbolicLink()) throw new Error('Backup file is a symlink');
    return {
      stream: createReadStream(rec.filePath),
      sizeBytes: rec.sizeBytes ?? 0,
    };
  }

  async deleteBackup(id: string): Promise<void> {
    const rec = await this.storage.getById(id);
    if (!rec) throw new Error('Backup not found');
    if (rec.filePath) {
      await fs.rm(rec.filePath, { force: true });
    }
    await this.storage.delete(id);
  }

  async listBackups(limit = 50, offset = 0) {
    return this.storage.list(limit, offset);
  }

  async getBackup(id: string) {
    return this.storage.getById(id);
  }
}
