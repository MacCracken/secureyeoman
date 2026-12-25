/**
 * Vector Store Types
 *
 * Interface for vector storage backends.
 */

export interface VectorResult {
  id: string;
  score: number;
  metadata?: Record<string, unknown>;
}

/** What fails throws, so that the index knows what it does not hold. */
export interface VectorStore {
  /** Insert a single vector, or replace the one that the ID has. */
  insert(id: string, vector: number[], metadata?: Record<string, unknown>): Promise<void>;

  /** Insert or replace multiple vectors in batch. */
  insertBatch(
    items: { id: string; vector: number[]; metadata?: Record<string, unknown> }[]
  ): Promise<void>;

  /** Search for nearest neighbors. Returns results sorted by descending similarity. */
  search(vector: number[], limit: number, threshold?: number): Promise<VectorResult[]>;

  /** Delete a vector by ID; false if it is not there, as far as the store can tell. */
  delete(id: string): Promise<boolean>;

  /** Get the number of stored vectors. */
  count(): Promise<number>;

  /** Shut down and release resources. */
  close(): Promise<void>;
}
