/**
 * FAISS Vector Store
 *
 * Uses faiss-node for local vector search with disk persistence.
 * Flat L2 index with cosine similarity via normalization.
 */

import type { VectorStore, VectorResult } from './types.js';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';

const PERSIST_DELAY_MS = 500;

type Item = Parameters<VectorStore['insertBatch']>[0][number];

/** The index knows positions only: what lies at each of them, in the order of the index. */
interface Sidecar {
  entries: Omit<Item, 'vector'>[];
}

export class FaissVectorStore implements VectorStore {
  private index: any = null;
  private readonly dimensions: number;
  private readonly persistDir: string;
  private entries: Sidecar['entries'] = [];
  private loading: Promise<void> | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(dimensions: number, persistDir: string) {
    this.dimensions = dimensions;
    this.persistDir = persistDir.replace(/^~(?=\/|$)/, homedir());
  }

  private get indexPath(): string {
    return path.join(this.persistDir, 'index.faiss');
  }

  private get sidecarPath(): string {
    return path.join(this.persistDir, 'sidecar.json');
  }

  /** Exists while the files are older than the index, also after a crash. */
  private get unsavedPath(): string {
    return path.join(this.persistDir, 'unsaved');
  }

  private ensureInitialized(): Promise<void> {
    if (this.index) return Promise.resolve();
    this.loading ??= this.load().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async load(): Promise<void> {
    let faiss: any;
    try {
      const module: any = await import('faiss-node');
      faiss = module.IndexFlatL2 ? module : module.default;
    } catch (err) {
      throw new Error(
        'The faiss back end needs the native module faiss-node, which the released binary and the ' +
          'container image cannot load. Set brain.vector.backend to qdrant or chroma there.',
        { cause: err }
      );
    }

    fs.mkdirSync(this.persistDir, { recursive: true });
    const saved = this.readFiles(faiss);
    this.entries = saved?.entries ?? [];
    this.index = saved?.index ?? new faiss.IndexFlatL2(this.dimensions);
  }

  /** What the last process saved, or null if it does not fit together or not this model. */
  private readFiles(faiss: any): { index: any; entries: Sidecar['entries'] } | null {
    if (fs.existsSync(this.unsavedPath)) return null;
    try {
      const { entries } = JSON.parse(fs.readFileSync(this.sidecarPath, 'utf-8')) as Sidecar;
      const index = faiss.IndexFlatL2.read(this.indexPath);
      const fits = index.getDimension() === this.dimensions && index.ntotal() === entries.length;
      return fits ? { index, entries } : null;
    } catch {
      return null;
    }
  }

  private persist(): void {
    this.index.write(this.indexPath);
    fs.writeFileSync(this.sidecarPath, JSON.stringify({ entries: this.entries } satisfies Sidecar));
    fs.rmSync(this.unsavedPath, { force: true });
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    fs.writeFileSync(this.unsavedPath, '');
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      try {
        this.persist();
      } catch {
        // The mark stays, so the next start does not take the old files for the index
      }
    }, PERSIST_DELAY_MS);
  }

  private normalize(vector: number[]): number[] {
    const magnitude = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
    if (magnitude === 0) return vector;
    return vector.map((v) => v / magnitude);
  }

  /** Take entries out of the index, where the later ones move up. */
  private remove(ids: Set<string>): number {
    const positions = this.entries.flatMap(({ id }, i) => (ids.has(id) ? [i] : []));
    if (positions.length > 0) {
      this.index.removeIds(positions);
      this.entries = this.entries.filter(({ id }) => !ids.has(id));
    }
    return positions.length;
  }

  async insert(id: string, vector: number[], metadata?: Record<string, unknown>): Promise<void> {
    await this.insertBatch([{ id, vector, metadata }]);
  }

  async insertBatch(items: Item[]): Promise<void> {
    await this.ensureInitialized();
    this.schedulePersist();
    this.remove(new Set(items.map(({ id }) => id)));
    for (const { id, vector, metadata } of items) {
      this.index.add(this.normalize(vector));
      this.entries.push({ id, metadata });
    }
  }

  async search(vector: number[], limit: number, threshold?: number): Promise<VectorResult[]> {
    await this.ensureInitialized();
    const k = Math.min(limit, this.entries.length);
    if (k === 0) return [];
    const { distances, labels } = this.index.search(this.normalize(vector), k) as {
      distances: number[];
      labels: number[];
    };

    return labels
      .flatMap((position, i): VectorResult[] => {
        const entry = this.entries[position];
        // Convert L2 distance to cosine similarity (normalized vectors: sim = 1 - d²/2)
        return entry ? [{ ...entry, score: 1 - distances[i]! / 2 }] : [];
      })
      .filter(({ score }) => threshold === undefined || score >= threshold)
      .sort((a, b) => b.score - a.score);
  }

  async delete(id: string): Promise<boolean> {
    await this.ensureInitialized();
    if (this.remove(new Set([id])) === 0) return false;
    this.schedulePersist();
    return true;
  }

  async count(): Promise<number> {
    await this.ensureInitialized();
    return this.entries.length;
  }

  async close(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
      this.persist();
    }
    this.index = null;
  }
}
