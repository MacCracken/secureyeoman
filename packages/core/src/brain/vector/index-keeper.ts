/**
 * VectorIndexKeeper — Runs semantic search for the gateway.
 *
 * The embedding model and the vector store are often services of their own, which can be
 * away when the gateway starts and at any time after. The keeper switches semantic search
 * on once both answer, off with the reason while one of them does not, and then brings the
 * index in line with the database, which also covers all that was stored before.
 */

import type { VectorConfig } from '@secureyeoman/shared';
import { createEmbeddingProvider } from '../../ai/embeddings/index.js';
import type { EmbeddingProvider } from '../../ai/embeddings/types.js';
import { PROVIDER_KEY_ENV } from '../../ai/provider-keys.js';
import { getSecret } from '../../config/loader.js';
import type { SecureLogger } from '../../logging/logger.js';
import { sleep } from '../../utils/sleep.js';
import type { BrainManager } from '../manager.js';
import type { BrainStorage } from '../storage.js';
import { createVectorStore } from './index.js';
import { VectorMemoryManager } from './manager.js';

const RETRY_MS = 60_000;
const CATCH_UP_MS = 5 * 60_000;

export interface VectorIndexKeeperDeps {
  config: VectorConfig;
  storage: BrainStorage;
  brainManager: BrainManager;
  logger: SecureLogger;
  /** How long to wait after a run that failed, and after one that did not. */
  retryMs?: number;
  catchUpMs?: number;
}

/** `fetch` says no more than "fetch failed"; what happened is in the cause. */
function reasonOf(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause instanceof Error ? err.cause.message : '';
  return cause && !err.message.includes(cause) ? `${err.message} (${cause})` : err.message;
}

async function named<T>(what: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    throw new Error(`${what}: ${reasonOf(err)}`, { cause: err });
  }
}

/** Where the vectors are. */
function describeStore(config: VectorConfig): string {
  const place = {
    faiss: config.faiss.persistDir,
    qdrant: `${config.qdrant.url} ${config.qdrant.collection}`,
    chroma: `${config.chroma.url} ${config.chroma.collection}`,
    agnos: config.agnos.runtimeUrl,
    daimon: config.daimon.url,
  }[config.backend];
  return `${config.backend} ${place}`;
}

/** What makes the vectors. When it changes, the entries are written again. */
function describeModel(config: VectorConfig, embedding: string, dimensions: number): string {
  const model = config.provider === 'local' ? config.local.model : config.api.model;
  return [embedding, model, dimensions].join(' ');
}

export class VectorIndexKeeper {
  private embedding: EmbeddingProvider | null = null;
  private apiKey: string | undefined;
  private vector: VectorMemoryManager | null = null;
  private dimensions = 0;

  private running: Promise<void> | null = null;
  private runAgain = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /** What the log says last: a reason, or null for a search that works. */
  private reported: string | null | undefined;

  constructor(private readonly deps: VectorIndexKeeperDeps) {}

  /** Does not wait for the services. */
  start(): void {
    this.deps.brainManager.setVectorMemory(null, 'it is still starting');
    void this.run();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.disconnect().catch((err: unknown) => {
      this.deps.logger.warn({ reason: reasonOf(err) }, 'Vector index was not closed properly');
    });
  }

  /** Look now, or once more after the present run. */
  run(): Promise<void> {
    if (this.running) {
      this.runAgain = true;
      return this.running;
    }
    if (this.timer) clearTimeout(this.timer);
    this.running = this.runOnce().finally(() => {
      this.running = null;
      if (this.stopped) return;
      if (this.runAgain) {
        this.runAgain = false;
        void this.run();
      }
    });
    return this.running;
  }

  private async runOnce(): Promise<void> {
    const { brainManager, logger, retryMs = RETRY_MS, catchUpMs = CATCH_UP_MS } = this.deps;
    let next = catchUpMs;
    try {
      const vector = await this.connect();
      if (await this.hasLostEntries(vector)) {
        logger.warn({}, 'The vector index lost entries, so all of them are written to it again');
        await vector.forgetAll();
      }
      if (this.stopped) return;
      brainManager.setVectorMemory(vector);
      if (this.reported !== null) {
        this.reported = null;
        logger.info({ backend: this.deps.config.backend }, 'Semantic search is available');
      }
      await this.catchUp(vector);
    } catch (err) {
      if (this.stopped) return;
      next = retryMs;
      const reason = reasonOf(err);
      brainManager.setVectorMemory(this.vector, reason);
      if (this.reported !== reason) {
        this.reported = reason;
        logger.warn(
          { reason, retryInSeconds: retryMs / 1000 },
          'Semantic search is not available; memories are searched by their words only'
        );
      }
    } finally {
      if (!this.stopped) {
        this.timer = setTimeout(() => void this.run(), next);
        this.timer.unref();
      }
    }
  }

  private async connect(): Promise<VectorMemoryManager> {
    const { config, storage, logger } = this.deps;

    const keyEnv = config.provider === 'local' ? null : PROVIDER_KEY_ENV[config.api.provider];
    const apiKey = keyEnv ? getSecret(keyEnv) : undefined;
    if (this.embedding && apiKey !== this.apiKey) await this.disconnect();
    this.apiKey = apiKey;
    const embedding = (this.embedding ??= createEmbeddingProvider(config, apiKey, logger));

    // Only an answer tells how wide the vectors of a model really are
    const [probe] = await named(
      `The embedding provider ${embedding.name} does not work`,
      embedding.embed(['Is anybody there?'])
    );
    if (!probe?.length) throw new Error(`${embedding.name} answered without an embedding`);
    // Nobody would close what is opened from here on
    if (this.stopped) throw new Error('It was stopped');
    if (this.vector && probe.length !== this.dimensions) {
      await this.vector.close();
      this.vector = null;
    }
    this.dimensions = probe.length;
    this.vector ??= new VectorMemoryManager({
      embeddingProvider: embedding,
      vectorStore: createVectorStore(config, this.dimensions),
      ledger: {
        storage,
        store: describeStore(config),
        model: describeModel(config, embedding.name, this.dimensions),
      },
      onFailure: (err) => {
        if (this.stopped) return;
        // Nobody else shall wait for it while it is looked into
        this.deps.brainManager.setVectorMemory(this.vector, reasonOf(err));
        void this.run();
      },
    });
    return this.vector;
  }

  private async hasLostEntries(vector: VectorMemoryManager): Promise<boolean> {
    const look = () =>
      named(`The vector store ${this.deps.config.backend} does not work`, vector.hasLostEntries());
    if (!(await look())) return false;
    // Another gateway on the same database may have been between two writes
    await sleep(2_000);
    return look();
  }

  private async catchUp(vector: VectorMemoryManager): Promise<void> {
    // It can take hours, so it gives way when somebody ran into trouble and waits for a look
    const { indexed, removed, refused } = await vector.catchUp(() => this.stopped || this.runAgain);
    if (indexed + removed > 0) {
      this.deps.logger.info({ indexed, removed }, 'Vector index brought in line with the database');
    }
    if (refused.length > 0) {
      this.deps.logger.warn(
        { count: refused.length, first: refused[0] },
        'Entries that cannot be indexed are found by their words only'
      );
    }
  }

  private async disconnect(): Promise<void> {
    const { vector, embedding } = this;
    this.vector = null;
    this.embedding = null;
    if (vector) await vector.close();
    else await embedding?.close?.();
  }
}
