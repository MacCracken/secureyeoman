/**
 * AGNOS Vector Store — delegates vector operations to the AGNOS runtime
 * for cross-project RAG (SecureYeoman knowledge accessible to other AGNOS agents).
 */

import type { VectorStore, VectorResult } from './types.js';
import type { AgnosClient } from '../../integrations/agnos/agnos-client.js';

const COLLECTION = 'secureyeoman_memories';
/** In chunks, to avoid oversized payloads. */
const CHUNK_SIZE = 100;

/**
 * The runtime gives its own ids, cannot delete or replace a single vector, and forgets all
 * when it stops. So this store knows which of its vectors stand for which entry, and begins
 * anew, with an empty collection, whenever one of the two was restarted.
 */
export class AgnosVectorStore implements VectorStore {
  private readonly client: AgnosClient;
  /** The valid vector of each entry. */
  private readonly current = new Map<string, string>();
  /** How many vectors the runtime got, with those that are no longer valid. */
  private sent = 0;
  private ready: Promise<void> | null = null;

  constructor(client: AgnosClient) {
    this.client = client;
  }

  private ensureInitialized(): Promise<void> {
    this.ready ??= this.reset().catch((err: unknown) => {
      this.ready = null;
      throw err;
    });
    return this.ready;
  }

  private async reset(): Promise<void> {
    if ((await this.client.vectorCollections()).has(COLLECTION)) {
      await this.client.deleteVectorCollection(COLLECTION);
    }
    this.current.clear();
    this.sent = 0;
  }

  async insert(id: string, vector: number[], metadata?: Record<string, unknown>): Promise<void> {
    await this.insertBatch([{ id, vector, metadata }]);
  }

  async insertBatch(
    items: { id: string; vector: number[]; metadata?: Record<string, unknown> }[]
  ): Promise<void> {
    await this.ensureInitialized();
    for (let i = 0; i < items.length; i += CHUNK_SIZE) {
      const chunk = items.slice(i, i + CHUNK_SIZE);
      const ids = await this.client.vectorInsert(
        COLLECTION,
        // The runtime wants a text. It gets our id: what an entry says could not be deleted
        chunk.map(({ id, vector, metadata }) => ({ embedding: vector, content: id, metadata }))
      );
      this.sent += chunk.length;
      chunk.forEach(({ id }, n) => this.current.set(id, ids[n]!));
    }
  }

  async search(vector: number[], limit: number, threshold?: number): Promise<VectorResult[]> {
    await this.ensureInitialized();
    if (this.current.size === 0) return [];
    // The vectors that are no longer valid take places among the nearest
    const outdated = this.sent - this.current.size;
    const results = await this.client.vectorSearch(COLLECTION, vector, limit + outdated, threshold);
    return results
      .filter(({ id, content }) => this.current.get(content) === id)
      .slice(0, limit)
      .map(({ content, score, metadata }) => ({ id: content, score, metadata }));
  }

  async delete(id: string): Promise<boolean> {
    return this.current.delete(id);
  }

  async count(): Promise<number> {
    await this.ensureInitialized();
    const held = (await this.client.vectorCollections()).get(COLLECTION) ?? 0;
    if (held < this.sent) await this.reset();
    return this.current.size;
  }

  async close(): Promise<void> {
    // No persistent connection to close
  }

  // ── RAG Methods (chunked text, supplements raw vector ops) ──

  /**
   * Ingest text into the AGNOS RAG pipeline for chunking and indexing.
   */
  async ingestText(
    text: string,
    metadata?: Record<string, unknown>,
    agentId?: string
  ): Promise<{ ingested: boolean; chunks?: number }> {
    return this.client.ragIngest(text, metadata, agentId);
  }

  /**
   * Query the AGNOS RAG index and return ranked chunks with formatted context.
   */
  async queryRag(
    query: string,
    topK?: number
  ): Promise<{
    chunks: { text: string; score: number; metadata?: Record<string, unknown> }[];
    context: string;
  }> {
    const result = await this.client.ragQuery(query, topK);
    const context = result.chunks
      .map((c, i) => `[${i + 1}] (score: ${c.score.toFixed(3)}) ${c.text}`)
      .join('\n\n');
    return { chunks: result.chunks, context };
  }
}
