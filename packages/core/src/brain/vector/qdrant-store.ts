/**
 * Qdrant Vector Store
 *
 * Uses @qdrant/js-client-rest for remote Qdrant vector search.
 * Auto-creates collection on first use. Auto-reconnects on failure.
 */

import { createHash } from 'node:crypto';
import type { VectorStore, VectorResult } from './types.js';

export interface QdrantStoreConfig {
  url: string;
  collection: string;
  dimensions: number;
}

interface QdrantClientLike {
  getCollection(name: string): Promise<{ config?: { params?: { vectors?: { size?: number } } } }>;
  createCollection(name: string, opts: unknown): Promise<unknown>;
  upsert(collection: string, opts: unknown): Promise<unknown>;
  query(
    collection: string,
    opts: unknown
  ): Promise<{
    points: { id: string | number; score: number; payload?: Record<string, unknown> | null }[];
  }>;
  delete(collection: string, opts: unknown): Promise<unknown>;
  count(collection: string, opts: unknown): Promise<{ count: number }>;
}

const REQUEST_TIMEOUT_MS = 30_000;

/** Qdrant takes no other ids than numbers and UUIDs, so ours is in the payload. */
function pointId(id: string): string {
  const hex = createHash('sha256').update(id).digest('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20)]
    .concat(hex.slice(20, 32))
    .join('-');
}

const toPoint = (id: string, vector: number[], metadata?: Record<string, unknown>) => ({
  id: pointId(id),
  vector,
  payload: { ...metadata, entryId: id },
});

export class QdrantVectorStore implements VectorStore {
  private client: QdrantClientLike | null = null;
  private readonly url: string;
  private readonly collection: string;
  private readonly dimensions: number;
  private initialized = false;

  constructor(config: QdrantStoreConfig) {
    this.url = config.url;
    this.collection = config.collection;
    this.dimensions = config.dimensions;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized && this.client) return;

    try {
      const qdrantModule = await import('@qdrant/js-client-rest');
      this.client = new qdrantModule.QdrantClient({
        url: this.url,
        timeout: REQUEST_TIMEOUT_MS,
        checkCompatibility: false,
      });
    } catch {
      throw new Error(
        '@qdrant/js-client-rest not installed. Install with: npm install @qdrant/js-client-rest'
      );
    }

    // Auto-create collection if it doesn't exist
    try {
      const { config } = await this.client.getCollection(this.collection);
      const size = config?.params?.vectors?.size;
      if (size !== undefined && size !== this.dimensions) {
        throw new Error(
          `The Qdrant collection "${this.collection}" holds vectors of ${size} dimensions, but the ` +
            `embedding model makes ${this.dimensions}. Set another name in ` +
            'brain.vector.qdrant.collection, or delete the collection.'
        );
      }
    } catch (err) {
      if ((err as { status?: number }).status !== 404) throw err;
      await this.client.createCollection(this.collection, {
        vectors: {
          size: this.dimensions,
          distance: 'Cosine',
        },
      });
    }

    this.initialized = true;
  }

  private async withReconnect<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch {
      // Reset initialization state and retry once
      this.initialized = false;
      this.client = null;
      await this.ensureInitialized();
      return operation();
    }
  }

  async healthCheck(): Promise<boolean> {
    try {
      await this.ensureInitialized();
      await this.client!.getCollection(this.collection);
      return true;
    } catch {
      return false;
    }
  }

  async insert(id: string, vector: number[], metadata?: Record<string, unknown>): Promise<void> {
    await this.ensureInitialized();

    await this.withReconnect(() =>
      this.client!.upsert(this.collection, {
        points: [toPoint(id, vector, metadata)],
        wait: true,
      })
    );
  }

  async insertBatch(
    items: { id: string; vector: number[]; metadata?: Record<string, unknown> }[]
  ): Promise<void> {
    await this.ensureInitialized();

    await this.withReconnect(() =>
      this.client!.upsert(this.collection, {
        points: items.map((item) => toPoint(item.id, item.vector, item.metadata)),
        wait: true,
      })
    );
  }

  async search(vector: number[], limit: number, threshold?: number): Promise<VectorResult[]> {
    await this.ensureInitialized();

    const { points } = await this.withReconnect(() =>
      this.client!.query(this.collection, {
        query: vector,
        limit,
        score_threshold: threshold,
        with_payload: true,
      })
    );

    return points.map(({ id, score, payload }) => {
      const { entryId, ...metadata } = payload ?? {};
      return { id: String(entryId ?? id), score, metadata };
    });
  }

  async delete(id: string): Promise<boolean> {
    await this.ensureInitialized();

    await this.withReconnect(() =>
      this.client!.delete(this.collection, {
        points: [pointId(id)],
        wait: true,
      })
    );
    return true;
  }

  async count(): Promise<number> {
    await this.ensureInitialized();

    // The figure in the collection info is an estimate
    const { count } = await this.withReconnect(() =>
      this.client!.count(this.collection, { exact: true })
    );
    return count;
  }

  async close(): Promise<void> {
    this.client = null;
    this.initialized = false;
  }
}
