/**
 * Audit Chain for SecureYeoman
 *
 * Security considerations:
 * - Append-only log structure prevents tampering
 * - Each entry is signed with HMAC-SHA256
 * - Chain integrity verified by linking entries via hashes
 * - Genesis block establishes chain root
 * - Verification can detect any modification to historical entries
 */

import { sha256, hmacSha256, secureCompare, uuidv7 } from '../utils/crypto.js';
import type { CryptoPool } from '../utils/crypto-pool.js';
import { AuditEntrySchema, type AuditEntry } from '@secureyeoman/shared';
import { getLogger, type SecureLogger } from './logger.js';
import { getCorrelationId } from '../utils/correlation-context.js';

const GENESIS_HASH = '0'.repeat(64); // Genesis block previous hash
const CHAIN_VERSION = '1.0.0';
/** The event that says where the chain starts once its oldest entries are deleted. */
const RETENTION_EVENT = 'audit_retention_applied';

export interface AuditChainStorage {
  /** Append an entry to storage */
  append(entry: AuditEntry): Promise<void>;
  /** Get the last entry (for chain continuation) */
  getLast(): Promise<AuditEntry | null>;
  /** Iterate all entries in order */
  iterate(): AsyncIterableIterator<AuditEntry>;
  /** Get entry count */
  count(): Promise<number>;
  /** Get entry by ID */
  getById(id: string): Promise<AuditEntry | null>;
  /**
   * Update the integrity fields of an existing entry in-place.
   * Used exclusively by AuditChain.repair() to re-sign after a hash-function change.
   */
  updateIntegrity(id: string, signature: string, previousEntryHash: string): Promise<void>;
  /**
   * For a storage that several processes append to: runs `work` with a storage that nobody
   * else can append to meanwhile. All that it changes is stored, or nothing.
   */
  exclusively?<T>(work: (storage: AuditChainStorage) => Promise<T>): Promise<T>;
  /** The last entry, with a number that is higher for each entry than for those before. */
  getEnd?(): Promise<{ entry: AuditEntry; seq: number } | null>;
}

/** The keys as they are now, after another process rotated them. */
export interface AuditSigningKeys {
  current: string;
  /** Keys that signed earlier entries, oldest first. */
  previous: string[];
}

export interface AuditChainConfig {
  /** Storage backend */
  storage: AuditChainStorage;
  /** Signing key for HMAC (from environment) */
  signingKey: string;
  /** Keys that signed earlier entries, oldest first. */
  previousSigningKeys?: readonly string[];
  /** Asked when an entry of another process has a signature that these keys do not explain. */
  loadKeys?: () => Promise<AuditSigningKeys | null>;
  /**
   * When true, a signature mismatch on the last entry during initialize()
   * triggers an automatic repair pass instead of throwing.  Safe to enable
   * in all environments — repair is idempotent and only re-signs entries
   * whose hash or signature no longer matches.
   */
  repairOnInit?: boolean;
  /** Optional worker thread pool for offloading crypto from the event loop */
  cryptoPool?: CryptoPool;
}

export interface VerificationResult {
  valid: boolean;
  entriesChecked: number;
  brokenAt?: string;
  error?: string;
}

/**
 * Replacer that recursively sorts all plain-object keys before serialization.
 *
 * This is needed because the `metadata` column is JSONB in PostgreSQL. JSONB
 * normalises key ordering alphabetically on storage, so when an entry is read
 * back the key order inside nested objects may differ from the original.
 * Using a deep-sorted replacer makes `computeEntryHash` return the same value
 * regardless of whether it is called at write time or at verify time after a
 * JSONB round-trip.
 */
function sortedKeysReplacer(_key: string, value: unknown): unknown {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    return Object.keys(obj)
      .sort()
      .reduce<Record<string, unknown>>((sorted, k) => {
        sorted[k] = obj[k];
        return sorted;
      }, {});
  }
  return value;
}

/**
 * Compute the hash of an audit entry (excluding integrity fields)
 */
function computeEntryHash(entry: AuditEntry): string {
  // Create a copy without integrity fields for hashing
  const hashData = {
    id: entry.id,
    correlationId: entry.correlationId,
    event: entry.event,
    level: entry.level,
    message: entry.message,
    userId: entry.userId,
    taskId: entry.taskId,
    metadata: entry.metadata,
    timestamp: entry.timestamp,
  };

  // Deep-sorted serialization: all object keys at every depth are sorted so
  // the hash is stable across JSONB round-trips and key-insertion-order
  // differences.
  const serialized = JSON.stringify(hashData, sortedKeysReplacer);
  return sha256(serialized);
}

/**
 * Compute the signature for an entry
 */
function computeSignature(entryHash: string, previousHash: string, signingKey: string): string {
  const dataToSign = `${entryHash}:${previousHash}`;
  return hmacSha256(dataToSign, signingKey);
}

type RecordParams = Omit<AuditEntry, 'id' | 'timestamp' | 'integrity'>;

/** An entry that was written, and the end of the chain after it. */
interface Appended {
  entry: AuditEntry;
  hash: string;
  before: number;
}

export class AuditChain {
  private readonly storage: AuditChainStorage;
  private signingKey: string;
  private readonly repairOnInit: boolean;
  private readonly cryptoPool: CryptoPool | null;
  private lastHash: string = GENESIS_HASH;
  /** What getEnd() counted before the last entry of this process. */
  private seqBefore = 0;
  private initialized = false;
  private logger: SecureLogger | null = null;
  /** Keys that signed earlier entries, oldest first. */
  private previousKeys: string[];
  private readonly loadKeys: AuditChainConfig['loadKeys'];
  private onEntry: ((entry: AuditEntry) => void) | null = null;

  /**
   * Promise queue that serializes all record() calls.
   * Concurrent callers (including fire-and-forget `void record(...)` sites)
   * would otherwise read the same stale this.lastHash before any of them
   * finishes writing, producing duplicate previousEntryHash values and
   * breaking chain verification with "previous hash mismatch".
   */
  private _recordQueue: Promise<unknown> = Promise.resolve();

  constructor(config: AuditChainConfig) {
    this.storage = config.storage;
    this.signingKey = config.signingKey;
    this.previousKeys = [...(config.previousSigningKeys ?? [])];
    this.loadKeys = config.loadKeys;
    this.repairOnInit = config.repairOnInit ?? false;
    this.cryptoPool = config.cryptoPool ?? null;

    // Validate signing key strength
    if (config.signingKey.length < 32) {
      throw new Error('Signing key must be at least 32 characters');
    }
  }

  /** Compute entry hash, delegating to the pool when available. */
  private async computeEntryHashAsync(entry: AuditEntry): Promise<string> {
    const hashData = {
      id: entry.id,
      correlationId: entry.correlationId,
      event: entry.event,
      level: entry.level,
      message: entry.message,
      userId: entry.userId,
      taskId: entry.taskId,
      metadata: entry.metadata,
      timestamp: entry.timestamp,
    };
    const serialized = JSON.stringify(hashData, sortedKeysReplacer);
    if (this.cryptoPool) {
      return this.cryptoPool.sha256(serialized);
    }
    return sha256(serialized);
  }

  /** Compute HMAC signature, delegating to the pool when available. */
  private async computeSignatureAsync(
    entryHash: string,
    previousHash: string,
    signingKey: string
  ): Promise<string> {
    const dataToSign = `${entryHash}:${previousHash}`;
    if (this.cryptoPool) {
      return this.cryptoPool.hmacSha256(dataToSign, signingKey);
    }
    return hmacSha256(dataToSign, signingKey);
  }

  /**
   * Update the signing key for rotation. The entry that says so is the last one with the
   * old key, which verify() goes on accepting for what it signed.
   */
  async updateSigningKey(newKey: string): Promise<void> {
    if (newKey.length < 32) {
      throw new Error('Signing key must be at least 32 characters');
    }

    // One step of the queue: an entry recorded meanwhile must not slip in between, signed
    // with the old key after the change
    await this.enqueue(async () => {
      const isKnown = () => newKey === this.signingKey || this.previousKeys.includes(newKey);
      if (isKnown()) return;
      await this._doRecord({
        event: 'signing_key_rotated',
        level: 'info',
        message: 'Audit chain signing key rotated',
      });
      if (isKnown()) return; // from another process, see followEnd()
      this.previousKeys.push(this.signingKey);
      this.signingKey = newKey;
    });
  }

  /**
   * Initialize the chain by loading the last entry
   */
  private _initPromise: Promise<void> | null = null;

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    // Deduplicate concurrent initialization calls
    if (this._initPromise) {
      return this._initPromise;
    }
    this._initPromise = this._doInitialize();
    try {
      await this._initPromise;
    } finally {
      this._initPromise = null;
    }
  }

  private async _doInitialize(): Promise<void> {
    try {
      this.logger = getLogger().child({ component: 'AuditChain' });
    } catch {
      // Logger not yet initialized, that's ok
    }

    const end = await this.storage.getEnd?.();
    const lastEntry = end ? end.entry : await this.storage.getLast();

    if (lastEntry) {
      this.lastHash = computeEntryHash(lastEntry);
      this.seqBefore = end?.seq ?? 0;

      if (this.repairOnInit) {
        // Full chain verification — a single-entry signature check is not sufficient
        // because a broken link in the *middle* of the chain may leave the last
        // entry's signature accidentally valid (e.g. after the JSONB metadata
        // key-order fix where only some entries had unsorted metadata keys).
        // Mark initialized before calling verify/repair to prevent re-entrant initialize().
        this.initialized = true;
        const verification = await this.verify();
        if (!verification.valid) {
          this.logger?.warn(
            {
              brokenAt: verification.brokenAt,
              error: verification.error,
            },
            'Audit chain integrity check failed — running automatic repair'
          );
          const { repairedCount, entriesTotal } = await this.repair();
          this.logger?.info({ repairedCount, entriesTotal }, 'Audit chain auto-repair complete');
        }
        return;
      } else {
        // Fast path: only verify the last entry's signature before accepting the chain.
        const isSigned = [this.signingKey, ...this.previousKeys].some((key) =>
          secureCompare(
            lastEntry.integrity.signature,
            computeSignature(this.lastHash, lastEntry.integrity.previousEntryHash, key)
          )
        );
        if (!isSigned) {
          throw new Error('Audit chain integrity compromised: last entry signature invalid');
        }
        this.initialized = true;
      }

      this.logger?.info(
        {
          entriesCount: await this.storage.count(),
          lastEntryId: lastEntry.id,
        },
        'Audit chain initialized'
      );
    } else {
      this.logger?.info('Audit chain initialized (empty chain)');
      this.initialized = true;
    }
  }

  /**
   * Record a new audit entry.
   *
   * All calls are serialized through an internal promise queue so that
   * concurrent callers (including fire-and-forget `void record(...)` sites)
   * never read a stale this.lastHash and corrupt the hash chain.
   */
  record(params: RecordParams): Promise<AuditEntry> {
    return this.enqueue(() => this._doRecord(params));
  }

  /** Run something that changes the chain, after everything that was asked for before. */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    // Errors from a previous enqueued call must not prevent subsequent ones from
    // running, so we catch and discard failures before attaching the next item.
    const next = this._recordQueue.then(work);
    this._recordQueue = next.catch(() => undefined);
    return next;
  }

  /**
   * Delete the oldest entries, and record where the chain starts now, so that verify() can
   * tell this from somebody deleting history. Returns the number of deleted entries.
   */
  applyRetention(
    purge: (storage: AuditChainStorage) => Promise<{ deleted: number; first: AuditEntry | null }>,
    policy: { maxAgeDays?: number; maxEntries?: number; appliedBy?: string }
  ): Promise<number> {
    return this.enqueue(async () => {
      // The entry that shows a break may be among those that go
      const before = await this.verify();
      const applied = await this.exclusively(async (storage) => {
        const { deleted, first } = await purge(storage);
        if (deleted === 0) return null;

        const record: RecordParams = {
          event: RETENTION_EVENT,
          level: before.valid ? 'info' : 'error',
          message: before.valid
            ? `Audit retention removed ${deleted} entries`
            : `Audit retention removed ${deleted} entries of a chain that did not verify`,
          userId: policy.appliedBy,
          metadata: {
            deleted,
            ...(policy.maxAgeDays !== undefined && { maxAgeDays: policy.maxAgeDays }),
            ...(policy.maxEntries !== undefined && { maxEntries: policy.maxEntries }),
            firstRetainedId: first?.id ?? null,
            firstRetainedPreviousHash: first?.integrity.previousEntryHash ?? null,
            chainValid: before.valid,
            ...(!before.valid && { brokenAt: before.brokenAt, chainError: before.error }),
          },
        };
        const lastHash = first ? this.lastHash : GENESIS_HASH;
        return { deleted, appended: await this.append(storage, record, lastHash) };
      });
      if (!applied) return 0;
      this.goOnAfter(applied.appended);
      return applied.deleted;
    });
  }

  private exclusively<T>(work: (storage: AuditChainStorage) => Promise<T>): Promise<T> {
    return this.storage.exclusively ? this.storage.exclusively(work) : work(this.storage);
  }

  /** Called with each entry that was recorded. */
  setListener(listener: (entry: AuditEntry) => void): void {
    this.onEntry = listener;
  }

  /** Internal implementation — called exclusively through record(). */
  private async _doRecord(params: RecordParams): Promise<AuditEntry> {
    if (!this.initialized) {
      await this.initialize();
    }
    return this.goOnAfter(
      await this.exclusively((storage) => this.append(storage, params, this.lastHash))
    );
  }

  /** Takes over the new end of the chain, once it is stored. */
  private goOnAfter({ entry, hash, before }: Appended): AuditEntry {
    this.lastHash = hash;
    this.seqBefore = before;
    this.onEntry?.(entry);
    return entry;
  }

  /** Write an entry behind the one with `lastHash`, or behind what others wrote since. */
  private async append(
    storage: AuditChainStorage,
    params: RecordParams,
    lastHash: string
  ): Promise<Appended> {
    const end = await storage.getEnd?.();
    const previousEntryHash = end ? await this.followEnd(end, lastHash) : lastHash;

    // Auto-enrich correlationId from AsyncLocalStorage if caller did not supply one
    const correlationId = params.correlationId ?? getCorrelationId();

    const entry: AuditEntry = {
      id: uuidv7(),
      correlationId,
      event: params.event,
      level: params.level,
      message: params.message,
      userId: params.userId,
      taskId: params.taskId,
      metadata: params.metadata,
      timestamp: Date.now(),
      integrity: {
        version: CHAIN_VERSION,
        signature: '', // Will be computed
        previousEntryHash,
      },
    };

    // Compute hash and signature (async when pool is available)
    const hash = await this.computeEntryHashAsync(entry);
    entry.integrity.signature = await this.computeSignatureAsync(
      hash,
      previousEntryHash,
      this.signingKey
    );

    // Validate against schema
    const validation = AuditEntrySchema.safeParse(entry);
    if (!validation.success) {
      throw new Error(`Invalid audit entry: ${validation.error.message}`);
    }

    // Persist
    await storage.append(entry);

    return { entry, hash, before: end?.seq ?? this.seqBefore };
  }

  /**
   * The hash that the next entry refers to: that of the last entry, which may be from another
   * process. If entries of this one are gone from the end, it is still the hash of the last
   * of those, so that verify() finds the gap.
   */
  private async followEnd(
    { entry, seq }: { entry: AuditEntry; seq: number },
    lastHash: string
  ): Promise<string> {
    if (seq <= this.seqBefore) return lastHash;
    const hash = await this.computeEntryHashAsync(entry);
    if (hash === lastHash) return hash;

    const { previousEntryHash, signature } = entry.integrity;
    const expected = await this.computeSignatureAsync(hash, previousEntryHash, this.signingKey);
    // An entry with the old key behind one with the new key would not verify
    if (!secureCompare(signature, expected)) await this.takeRotatedKey();
    return hash;
  }

  /** Goes on with the key that another process rotated to. False if it did not do that. */
  private async takeRotatedKey(): Promise<boolean> {
    const keys = await this.loadKeys?.();
    if (!keys?.previous.includes(this.signingKey)) return false;
    this.previousKeys = keys.previous;
    this.signingKey = keys.current;
    return true;
  }

  /**
   * Verify the entire audit chain integrity.
   *
   * Entries may be signed with an earlier key, as long as it is not older than that of the
   * entry before: whoever got hold of a retired key can not append with it.
   */
  async verify(): Promise<VerificationResult> {
    if (!this.initialized) {
      await this.initialize();
    }

    let entriesChecked = 0;
    let previous: string | null = null;
    let keys = [...this.previousKeys, this.signingKey];
    let keyIndex = 0;

    // Where the chain starts, and where the latest signed record of retention says it does
    let start: { id: unknown; previousHash: unknown } | null = null;
    let retained: { id: unknown; previousHash: unknown } | null = null;

    try {
      for await (const entry of this.storage.iterate()) {
        entriesChecked++;
        const { previousEntryHash, signature } = entry.integrity;

        // Check previous hash matches
        if (previous === null) {
          start = { id: entry.id, previousHash: previousEntryHash };
        } else if (previousEntryHash !== previous) {
          return {
            valid: false,
            entriesChecked,
            brokenAt: entry.id,
            error: 'Chain link broken: previous hash mismatch',
          };
        }

        // Verify signature
        const entryHash = await this.computeEntryHashAsync(entry);
        const isSignedWith = async (key: string): Promise<boolean> =>
          secureCompare(
            signature,
            await this.computeSignatureAsync(entryHash, previousEntryHash, key)
          );
        const findKey = async (): Promise<boolean> => {
          while (keyIndex < keys.length && !(await isSignedWith(keys[keyIndex]!))) keyIndex++;
          return keyIndex < keys.length;
        };
        let isSigned = await findKey();
        if (!isSigned && (await this.takeRotatedKey())) {
          // Those from before are the first of these, too
          keys = [...this.previousKeys, this.signingKey];
          isSigned = await findKey();
        }
        if (!isSigned) {
          return {
            valid: false,
            entriesChecked,
            brokenAt: entry.id,
            error: 'Signature verification failed',
          };
        }

        if (entry.event === RETENTION_EVENT) {
          retained = {
            id: entry.metadata?.firstRetainedId,
            previousHash: entry.metadata?.firstRetainedPreviousHash,
          };
        }

        // Move to next
        previous = entryHash;
      }

      if (
        start &&
        start.previousHash !== GENESIS_HASH &&
        !(retained && retained.id === start.id && retained.previousHash === start.previousHash)
      ) {
        return {
          valid: false,
          entriesChecked,
          brokenAt: String(start.id),
          error: 'Chain link broken: previous hash mismatch',
        };
      }

      return {
        valid: true,
        entriesChecked,
      };
    } catch (error) {
      return {
        valid: false,
        entriesChecked,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Get chain statistics
   */
  async getStats(): Promise<{
    entriesCount: number;
    chainValid: boolean;
    lastVerification?: number;
    chainError?: string;
    chainBrokenAt?: string;
  }> {
    const count = await this.storage.count();
    const verification = await this.verify();

    return {
      entriesCount: count,
      chainValid: verification.valid,
      lastVerification: Date.now(),
      chainError: verification.error,
      chainBrokenAt: verification.brokenAt,
    };
  }

  /**
   * Repair the audit chain by re-signing every entry with the current signing
   * key and the deep-sorted hash function.
   *
   * This is needed when the chain was built with an older version of
   * `computeEntryHash` (e.g. before JSONB metadata key-order normalisation was
   * introduced).  The operation is idempotent: entries whose hash + signature
   * already match are left untouched.
   *
   * Repair is serialized through the same queue as record() so it never races
   * with an in-flight write about to update this.lastHash.  New record() calls
   * that arrive during repair will queue behind it.
   *
   * Returns the number of entries that were actually re-signed and the final
   * chain hash.
   */
  repair(): Promise<{ repairedCount: number; entriesTotal: number }> {
    return this.enqueue(() => this._doRepair());
  }

  /** Internal repair implementation — called exclusively through repair(). */
  private async _doRepair(): Promise<{ repairedCount: number; entriesTotal: number }> {
    if (!this.initialized) {
      await this.initialize();
    }

    let previousHash = GENESIS_HASH;
    let repairedCount = 0;
    let entriesTotal = 0;

    for await (const entry of this.storage.iterate()) {
      entriesTotal++;

      const entryHash = await this.computeEntryHashAsync(entry);
      const expectedSig = await this.computeSignatureAsync(
        entryHash,
        previousHash,
        this.signingKey
      );

      const needsRepair =
        entry.integrity.previousEntryHash !== previousHash ||
        !secureCompare(entry.integrity.signature, expectedSig);

      if (needsRepair) {
        await this.storage.updateIntegrity(entry.id, expectedSig, previousHash);
        repairedCount++;
      }

      previousHash = entryHash;
    }

    // Update in-memory last hash so new records chain correctly
    this.lastHash = previousHash;

    this.logger?.info({ repairedCount, entriesTotal }, 'Audit chain repair complete');

    return { repairedCount, entriesTotal };
  }

  /**
   * Create a forensic snapshot of the chain state.
   * Used before recovery operations.
   *
   * Waits for any in-flight record() to settle before reading this.lastHash
   * so the snapshot always reflects a consistent chain tip.
   */
  async createSnapshot(): Promise<{
    timestamp: number;
    entriesCount: number;
    lastHash: string;
    lastEntryId: string | null;
  }> {
    // Wait for the tail of the record queue — swallow errors so a failed
    // record() doesn't block the snapshot.
    await this._recordQueue.catch(() => undefined);

    const lastEntry = await this.storage.getLast();

    return {
      timestamp: Date.now(),
      entriesCount: await this.storage.count(),
      lastHash: this.lastHash,
      lastEntryId: lastEntry?.id ?? null,
    };
  }
}

/**
 * In-memory storage for testing
 */
// Import and re-export query types from sqlite-storage
import type { AuditQueryOptions, AuditQueryResult } from './sqlite-storage.js';
export type { AuditQueryOptions, AuditQueryResult } from './sqlite-storage.js';

export class InMemoryAuditStorage implements AuditChainStorage {
  private entries: AuditEntry[] = [];

  async append(entry: AuditEntry): Promise<void> {
    this.entries.push(entry);
  }

  async getLast(): Promise<AuditEntry | null> {
    return this.entries[this.entries.length - 1] ?? null;
  }

  async *iterate(): AsyncIterableIterator<AuditEntry> {
    for (const entry of this.entries) {
      yield entry;
    }
  }

  async count(): Promise<number> {
    return this.entries.length;
  }

  async getById(id: string): Promise<AuditEntry | null> {
    return this.entries.find((e) => e.id === id) ?? null;
  }

  async updateIntegrity(id: string, signature: string, previousEntryHash: string): Promise<void> {
    const entry = this.entries.find((e) => e.id === id);
    if (entry) {
      entry.integrity.signature = signature;
      entry.integrity.previousEntryHash = previousEntryHash;
    }
  }

  async query(opts: AuditQueryOptions = {}): Promise<AuditQueryResult> {
    let filtered = this.entries.slice();

    if (opts.from !== undefined) {
      filtered = filtered.filter((e) => e.timestamp >= opts.from!);
    }
    if (opts.to !== undefined) {
      filtered = filtered.filter((e) => e.timestamp <= opts.to!);
    }
    if (opts.level?.length) {
      filtered = filtered.filter((e) => opts.level!.includes(e.level));
    }
    if (opts.event?.length) {
      filtered = filtered.filter((e) => opts.event!.includes(e.event));
    }
    if (opts.userId !== undefined) {
      filtered = filtered.filter((e) => e.userId === opts.userId);
    }
    if (opts.taskId !== undefined) {
      filtered = filtered.filter((e) => e.taskId === opts.taskId);
    }

    const total = filtered.length;

    // Sort: default descending (newest first)
    if (opts.order === 'asc') {
      filtered.sort((a, b) => a.timestamp - b.timestamp);
    } else {
      filtered.sort((a, b) => b.timestamp - a.timestamp);
    }

    const limit = Math.min(opts.limit ?? 50, 1000);
    const offset = opts.offset ?? 0;
    const entries = filtered.slice(offset, offset + limit);

    return { entries, total, limit, offset };
  }
}
