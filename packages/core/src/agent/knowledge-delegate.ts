/**
 * Knowledge Delegate — Forwards RAG/brain queries to a parent SY instance.
 *
 * Agents do not have a local vector store or BrainManager. When an agent
 * needs context (e.g. for personality grounding or memory recall), it asks the
 * parent's REST API for the memories and the knowledge entries that match.
 */

import { authHeaders } from '../cli/utils.js';
import type { SecureLogger } from '../logging/logger.js';

export interface KnowledgeDelegateConfig {
  /** Parent SY instance URL */
  parentUrl: string;
  /** Agent registration token for parent auth */
  registrationToken?: string;
  /** Timeout for knowledge queries in ms. Default: 15_000 */
  timeoutMs?: number;
}

export interface KnowledgeQueryOptions {
  /** Natural language query */
  query: string;
  /** Personality ID to scope the query */
  personalityId?: string;
  /** Maximum number of results */
  limit?: number;
  /** `knowledge` for knowledge entries, else memory types. Default: everything */
  types?: string[];
}

export interface KnowledgeResult {
  content: string;
  source: string;
  /** `knowledge` or the type of the memory */
  type: string;
  metadata: Record<string, unknown>;
}

export interface KnowledgeQueryResponse {
  /** Best matches first */
  results: KnowledgeResult[];
  queryTimeMs: number;
}

/** What both kinds of entry of a parent's brain have in common. */
interface BrainEntry {
  id: string;
  content: string;
  source: string;
  type?: string;
  importance?: number;
  topic?: string;
  confidence?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

export class KnowledgeDelegate {
  private readonly parentUrl: string;
  private readonly registrationToken?: string;
  private readonly timeoutMs: number;
  private readonly logger?: SecureLogger;

  constructor(config: KnowledgeDelegateConfig, logger?: SecureLogger) {
    this.parentUrl = config.parentUrl.replace(/\/$/, '');
    this.registrationToken = config.registrationToken;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.logger = logger?.child({ component: 'knowledge-delegate' });
  }

  /**
   * Query the parent's brain/RAG for relevant knowledge.
   * Throws when the parent does not answer, which is not the same as knowing nothing.
   */
  async query(options: KnowledgeQueryOptions): Promise<KnowledgeQueryResponse> {
    const start = performance.now();
    const limit = options.limit ?? 10;
    const types = options.types ?? [];
    const memoryTypes = types.filter((type) => type !== 'knowledge');

    const params = { limit: String(limit), personalityId: options.personalityId };
    const lists: Promise<KnowledgeResult[]>[] = [];
    // The TypeScript gateway takes one type at a time.
    for (const type of types.length > 0 ? memoryTypes : [undefined]) {
      lists.push(this.search('memories', { ...params, search: options.query, type }));
    }
    if (types.length === 0 || types.includes('knowledge')) {
      // sy-core calls the search `q` here, the TypeScript gateway `search`.
      lists.push(this.search('knowledge', { ...params, search: options.query, q: options.query }));
    }

    // Each list has its best match first, but their scores do not compare: take turns.
    const found = await Promise.all(lists);
    const longest = Math.max(...found.map((list) => list.length));
    const results = Array.from({ length: longest }, (_, i) =>
      found.flatMap((list) => list[i] ?? [])
    )
      .flat()
      .slice(0, limit);

    const queryTimeMs = performance.now() - start;
    this.logger?.debug(
      { results: results.length, queryTimeMs: queryTimeMs.toFixed(0) },
      'Knowledge query completed'
    );
    return { results, queryTimeMs };
  }

  private async search(
    kind: 'memories' | 'knowledge',
    params: Record<string, string | undefined>
  ): Promise<KnowledgeResult[]> {
    const given = Object.entries(params).filter((p): p is [string, string] => p[1] !== undefined);
    const response = await fetch(
      `${this.parentUrl}/api/v1/brain/${kind}?${new URLSearchParams(given).toString()}`,
      {
        headers: authHeaders(this.registrationToken),
        signal: AbortSignal.timeout(this.timeoutMs),
      }
    );
    if (!response.ok) {
      throw new Error(`The parent refused the knowledge query (${response.status})`);
    }
    const body = (await response.json()) as Record<string, BrainEntry[]>;
    return (body[kind] ?? []).map((entry) => ({
      content: entry.content,
      source: entry.source,
      type: entry.type ?? 'knowledge',
      metadata: {
        id: entry.id,
        topic: entry.topic,
        importance: entry.importance,
        confidence: entry.confidence,
      },
    }));
  }

  /**
   * Store a memory entry on the parent (e.g. from agent conversation).
   * Non-fatal — agents continue operating even if parent is unreachable.
   */
  async remember(data: {
    type: string;
    content: string;
    source: string;
    personalityId?: string;
    importance?: number;
  }): Promise<boolean> {
    try {
      const response = await fetch(`${this.parentUrl}/api/v1/brain/memories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders(this.registrationToken) },
        body: JSON.stringify(data),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        this.logger?.debug({ status: response.status }, 'Remember request rejected by parent');
        return false;
      }

      this.logger?.debug({ type: data.type }, 'Memory stored on parent');
      return true;
    } catch (err) {
      this.logger?.warn(
        { error: err instanceof Error ? err.message : String(err) },
        'Failed to store memory on parent'
      );
      return false;
    }
  }
}
