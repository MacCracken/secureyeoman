/**
 * VectorMemoryManager — Orchestrates embedding provider + vector store
 * for semantic memory and knowledge search.
 */

import type { EmbeddingProvider } from '../../ai/embeddings/types.js';
import type { VectorStore, VectorResult } from './types.js';
import type { Memory, KnowledgeEntry } from '../types.js';
import { toErrorMessage } from '../../utils/errors.js';
import { indexFingerprint, type BrainStorage, type VectorIndexName } from '../storage.js';

/** How many texts go to the embedding model at a time. */
const BATCH_SIZE = 64;
/** How long somebody waits for the embedding of one text before the search goes on without. */
const ANSWER_WITHIN_MS = 10_000;
/** Nobody reads further down than this in the results of a search. */
const MAX_CANDIDATES = 10_000;
const PROBE = 'Is anybody there?';
/** Neither a memory nor a piece of knowledge, so no search finds it. */
const PROBE_ID = 'probe';

export interface VectorMemoryManagerDeps {
  embeddingProvider: EmbeddingProvider;
  vectorStore: VectorStore;
  /**
   * Where it is written down what the index holds, and which one it is: vectors of another
   * model do not compare. Needed for `catchUp`.
   */
  ledger?: VectorIndexName & { storage: BrainStorage };
  /** Is told when the embedding model or the store fails somebody. */
  onFailure?: (err: unknown) => void;
}

/** A memory or a piece of knowledge, as the index sees it. */
interface Entry {
  id: string;
  text: string;
  // In the store, so that searches can filter to the correct scope.
  // null means global/unscoped (accessible to all personalities).
  metadata: { personalityId: string | null; [key: string]: unknown };
}

interface Refused {
  id: string;
  reason: string;
}

const memoryEntry = (memory: Memory): Entry => ({
  id: `memory:${memory.id}`,
  text: memory.content,
  metadata: {
    type: 'memory',
    memoryType: memory.type,
    source: memory.source,
    personalityId: memory.personalityId ?? null,
  },
});

const knowledgeEntry = (entry: KnowledgeEntry): Entry => ({
  id: `knowledge:${entry.id}`,
  text: `${entry.topic}: ${entry.content}`,
  metadata: {
    type: 'knowledge',
    topic: entry.topic,
    source: entry.source,
    personalityId: entry.personalityId ?? null,
  },
});

function isRateLimit(err: unknown): boolean {
  return /\b429\b|rate limit/i.test(toErrorMessage(err));
}

export class VectorMemoryManager {
  private readonly embedding: EmbeddingProvider;
  private readonly store: VectorStore;
  private readonly ledger: VectorMemoryManagerDeps['ledger'];
  private readonly onFailure: VectorMemoryManagerDeps['onFailure'];
  private lastWrite: Promise<unknown> = Promise.resolve();
  private closed = false;
  /** Texts that the model did not take. Not asked again before the next start. */
  private readonly refused = new Set<string>();

  constructor(deps: VectorMemoryManagerDeps) {
    this.embedding = deps.embeddingProvider;
    this.store = deps.vectorStore;
    this.ledger = deps.ledger;
    this.onFailure = deps.onFailure;
  }

  async indexMemory(memory: Memory): Promise<void> {
    await this.indexOne(memoryEntry(memory));
  }

  async indexKnowledge(entry: KnowledgeEntry): Promise<void> {
    await this.indexOne(knowledgeEntry(entry));
  }

  /**
   * Search memories by semantic similarity.
   * When personalityId is provided, only returns memories belonging to that
   * personality or global (null) memories. Pass undefined to search all (omnipresent).
   */
  async searchMemories(
    query: string,
    limit: number,
    threshold?: number,
    personalityId?: string | null
  ): Promise<VectorResult[]> {
    if (!query.trim()) return []; // Has no meaning, and some models refuse it
    return this.reportFailure(async () =>
      this.search('memory:', await this.embedOne(query), limit, threshold, personalityId)
    );
  }

  /**
   * Search knowledge by semantic similarity.
   * When personalityId is provided, only returns entries belonging to that
   * personality or global (null) entries. Pass undefined to search all (omnipresent).
   */
  async searchKnowledge(
    query: string,
    limit: number,
    threshold?: number,
    personalityId?: string | null
  ): Promise<VectorResult[]> {
    if (!query.trim()) return []; // Has no meaning, and some models refuse it
    return this.reportFailure(async () =>
      this.search('knowledge:', await this.embedOne(query), limit, threshold, personalityId)
    );
  }

  /**
   * Search memories using a pre-computed vector (for context-fused retrieval).
   */
  async searchMemoriesByVector(
    vector: number[],
    limit: number,
    threshold?: number,
    personalityId?: string | null
  ): Promise<VectorResult[]> {
    return this.reportFailure(() =>
      this.search('memory:', vector, limit, threshold, personalityId)
    );
  }

  /**
   * Search knowledge using a pre-computed vector (for context-fused retrieval).
   */
  async searchKnowledgeByVector(
    vector: number[],
    limit: number,
    threshold?: number,
    personalityId?: string | null
  ): Promise<VectorResult[]> {
    return this.reportFailure(() =>
      this.search('knowledge:', vector, limit, threshold, personalityId)
    );
  }

  async removeMemory(id: string): Promise<void> {
    await this.reportFailure(() => this.remove(`memory:${id}`));
  }

  async removeKnowledge(id: string): Promise<void> {
    await this.reportFailure(() => this.remove(`knowledge:${id}`));
  }

  /** Write the entries to the index whether it holds them or not. */
  async reindexAll(memories: Memory[], knowledge: KnowledgeEntry[]): Promise<{ indexed: number }> {
    return this.reportFailure(async () => {
      let indexed = 0;
      for (const entries of [memories.map(memoryEntry), knowledge.map(knowledgeEntry)]) {
        for (let i = 0; i < entries.length; i += BATCH_SIZE) {
          const batch = entries.slice(i, i + BATCH_SIZE);
          indexed += batch.length - (await this.indexWhatTheModelTakes(batch)).length;
        }
      }
      return { indexed };
    });
  }

  // ── Keeping the index in line with the database ────────────

  /** Whether the store has less than it was given, say because its data were deleted. */
  async hasLostEntries(): Promise<boolean> {
    const { storage, store } = this.requireLedger();
    return this.write(async () => {
      // Counted before and after, as another gateway may add or delete entries meanwhile
      const before = await storage.countIndexed(store);
      const held = await this.store.count();
      return held < before && held < (await storage.countIndexed(store));
    });
  }

  /** Take the index for empty, so that `catchUp` writes everything again. */
  async forgetAll(): Promise<void> {
    const { storage, store } = this.requireLedger();
    await this.write(() => storage.clearIndexed(store));
  }

  /**
   * Take out of the index what is no longer in the database, and write to it what it lacks
   * or holds in an older version. Answers which entries the model refuses.
   */
  async catchUp(
    isStopped: () => boolean = () => false
  ): Promise<{ indexed: number; removed: number; refused: Refused[] }> {
    const { storage, ...index } = this.requireLedger();
    const done = { indexed: 0, removed: 0, refused: [] as Refused[] };

    let deleted = await storage.listDeletedFromIndex(index.store, BATCH_SIZE);
    while (deleted.length > 0 && !isStopped()) {
      for (const id of deleted) await this.remove(id);
      done.removed += deleted.length;
      deleted = await storage.listDeletedFromIndex(index.store, BATCH_SIZE);
    }

    const pages = [
      async (after: string) =>
        (await storage.listUnindexedMemories(index, after, BATCH_SIZE)).map(memoryEntry),
      async (after: string) =>
        (await storage.listUnindexedKnowledge(index, after, BATCH_SIZE)).map(knowledgeEntry),
    ];
    for (const nextPage of pages) {
      let page = await nextPage('');
      while (page.length > 0 && !isStopped()) {
        const entries = page.filter((entry) => !this.refused.has(this.fingerprint(entry)));
        const refused = await this.indexWhatTheModelTakes(entries);
        done.indexed += entries.length - refused.length;
        done.refused.push(...refused);
        page = await nextPage(page.at(-1)!.id.replace(/^\w+:/, ''));
      }
    }
    return done;
  }

  async close(): Promise<void> {
    try {
      await this.write(async () => {
        this.closed = true;
        await this.store.close();
      });
    } finally {
      await this.embedding.close?.();
    }
  }

  // ── Internals ──────────────────────────────────────────────

  private async reportFailure<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      this.onFailure?.(err);
      throw err;
    }
  }

  private requireLedger() {
    if (!this.ledger) throw new Error('This vector index has no ledger');
    return this.ledger;
  }

  private fingerprint({ text, metadata }: Entry): string {
    return indexFingerprint(this.ledger?.model ?? '', metadata.personalityId, text);
  }

  /** One after the other, so that the ledger says what the store holds. */
  private write<T>(work: () => Promise<T>): Promise<T> {
    const result = this.lastWrite.then(async () => {
      if (this.closed) throw new Error('The vector index is closed');
      return work();
    });
    this.lastWrite = result.catch(() => {});
    return result;
  }

  /** For somebody who waits: the provider itself would try for minutes. */
  private async embedOne(text: string): Promise<number[]> {
    let timer: ReturnType<typeof setTimeout>;
    const tooLate = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`The embedding model did not answer within ${ANSWER_WITHIN_MS / 1000} s`));
      }, ANSWER_WITHIN_MS);
    });
    const [vector] = await Promise.race([this.embedding.embed([text]), tooLate]).finally(() => {
      clearTimeout(timer);
    });
    if (!vector) throw new Error('The embedding model answered without an embedding');
    return vector;
  }

  private async indexOne(entry: Entry): Promise<void> {
    await this.reportFailure(async () => {
      const vector = await this.embedOne(entry.text);
      await this.write(async () => {
        await this.store.insert(entry.id, vector, entry.metadata);
        await this.markIndexed([entry]);
      });
    });
  }

  private async indexBatch(entries: Entry[]): Promise<void> {
    if (entries.length === 0) return;
    const vectors = await this.embedWithBackpressure(entries.map(({ text }) => text));
    if (vectors.length !== entries.length) {
      throw new Error(
        `The embedding model answered ${entries.length} texts with ${vectors.length} embeddings`
      );
    }
    await this.write(async () => {
      await this.store.insertBatch(
        vectors.map((vector, i) => ({
          id: entries[i]!.id,
          vector,
          metadata: entries[i]!.metadata,
        }))
      );
      await this.markIndexed(entries);
    });
  }

  /**
   * One text that is too long for the model makes it refuse the whole batch. Answers which
   * entries are to blame themselves; throws if anything else is.
   */
  private async indexWhatTheModelTakes(entries: Entry[], again = false): Promise<Refused[]> {
    try {
      await this.indexBatch(entries);
      return [];
    } catch (err) {
      if (isRateLimit(err)) throw err;
      // The same with a short text. A store whose disk is full still answers searches
      const [probe] = await this.embedding.embed([PROBE]);
      await this.write(() => this.store.insert(PROBE_ID, probe!, { type: 'probe' }));
      await this.remove(PROBE_ID);
      if (entries.length === 1) {
        // Unless it was a trouble that is over now
        if (!again) return this.indexWhatTheModelTakes(entries, true);
        this.refused.add(this.fingerprint(entries[0]!));
        return [{ id: entries[0]!.id, reason: toErrorMessage(err) }];
      }
      const half = Math.ceil(entries.length / 2);
      return [
        ...(await this.indexWhatTheModelTakes(entries.slice(0, half))),
        ...(await this.indexWhatTheModelTakes(entries.slice(half))),
      ];
    }
  }

  private async markIndexed(entries: Entry[]): Promise<void> {
    await this.ledger?.storage.markIndexed(
      this.ledger.store,
      entries.map((entry) => ({ id: entry.id, fingerprint: this.fingerprint(entry) }))
    );
  }

  private async remove(id: string): Promise<void> {
    await this.write(async () => {
      await this.store.delete(id);
      await this.ledger?.storage.unmarkIndexed(this.ledger.store, id);
    });
  }

  /** Ask for more until there are enough of this kind and scope, or no more. */
  private async search(
    prefix: string,
    vector: number[],
    limit: number,
    threshold?: number,
    personalityId?: string | null
  ): Promise<VectorResult[]> {
    for (let candidates = limit * 2; ; candidates *= 4) {
      const results = await this.store.search(vector, candidates, threshold);
      const found = results.filter((r) => {
        if (!r.id.startsWith(prefix)) return false;
        if (personalityId === undefined) return true; // omnipresent — see all
        const storedPid = r.metadata?.personalityId ?? null;
        return storedPid === null || storedPid === personalityId;
      });
      if (found.length >= limit || results.length < candidates || candidates >= MAX_CANDIDATES) {
        return found.slice(0, limit).map((r) => ({ ...r, id: r.id.slice(prefix.length) }));
      }
    }
  }

  /** The delay before the next batch: none at first, more on a 429, less on success. */
  private delayMs = 0;

  private async embedWithBackpressure(batch: string[]): Promise<number[][]> {
    const MAX_DELAY_MS = 10_000;
    const BACKOFF_FACTOR = 2;
    const INITIAL_BACKOFF_MS = 500;

    const wait = () => new Promise((r) => setTimeout(r, this.delayMs));
    if (this.delayMs > 0) await wait();
    try {
      const vectors = await this.embedding.embed(batch);
      this.delayMs = Math.floor(this.delayMs / 2);
      return vectors;
    } catch (err: unknown) {
      if (isRateLimit(err)) {
        this.delayMs = Math.min(
          MAX_DELAY_MS,
          Math.max(INITIAL_BACKOFF_MS, this.delayMs * BACKOFF_FACTOR)
        );
        // Retry once after delay
        await wait();
        return this.embedding.embed(batch);
      }
      throw err;
    }
  }
}
