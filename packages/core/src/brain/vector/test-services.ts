/**
 * Stand-ins for the services of vector memory, for tests: an embedding model that knows a
 * few words, a Qdrant, a Chroma and an AGNOS runtime that are as strict as the real ones. All on localhost.
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

type Answer = [status: number, body?: unknown];
type Handler = (method: string, path: string, body: any) => Answer;

export interface TestService {
  url: string;
  requests: { method: string; path: string; body: any }[];
  /** Answers everything with an error until it is set to false again. */
  down: boolean;
  /** How long each answer takes. */
  delayMs: number;
  close(): Promise<void>;
}

async function serve(handler: Handler, port = 0): Promise<TestService> {
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk: Buffer) => (text += chunk.toString()));
    req.on('end', () => {
      const body = text ? JSON.parse(text) : undefined;
      const [path = ''] = (req.url ?? '').split('?');
      const [status, answer] = service.down
        ? [500, { error: 'out of order' }]
        : handler(req.method!, path, body);
      service.requests.push({ method: req.method!, path, body });
      setTimeout(() => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(answer ?? null));
      }, service.delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const service: TestService = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests: [],
    down: false,
    delayMs: 0,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
  return service;
}

const MEANINGS = [/car|automobile|vehicle/i, /soup|dinner|meal|cook/i, /server|gateway|computer/i];

/** One axis per meaning, and one for texts without any of them. */
export function meaningOf(text: string): number[] {
  const vector = MEANINGS.map((words) => (words.test(text) ? 1 : 0));
  return [...vector, vector.some(Boolean) ? 0 : 1];
}

/** Speaks as OpenAI and as Ollama. Refuses a batch with a text of more than 10,000 characters. */
export function startEmbeddingService(port?: number): Promise<TestService> {
  return serve((_method, path, body) => {
    if (!body?.input) return [404];
    const { input } = body;
    if (input.some((text: string) => text.length > 10_000)) return [400, { error: 'too long' }];
    const embeddings: number[][] = input.map(meaningOf);
    if (path === '/api/embed') return [200, { embeddings }];
    if (!path.endsWith('/embeddings')) return [404];
    return [200, { data: embeddings.map((embedding, index) => ({ index, embedding })) }];
  }, port);
}

function cosine(a: number[], b: number[]): number {
  const dot = (x: number[], y: number[]) => x.reduce((sum, v, i) => sum + v * y[i]!, 0);
  return dot(a, b) / Math.sqrt(dot(a, a) * dot(b, b));
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export async function startQdrant(port?: number) {
  const collections = new Map<
    string,
    { size: number; points: Map<string, { vector: number[]; payload: Record<string, unknown> }> }
  >();
  const ok = (result: unknown): Answer => [200, { result, status: 'ok', time: 0 }];
  const wrong = (error: string): Answer => [400, { status: { error }, time: 0 }];

  /** As one whose disk is full: it still answers searches. */
  const state = { readOnly: false };
  const service = await serve((method, path, body) => {
    const [, root, name = '', points, action] = path.split('/');
    if (root !== 'collections') return [404];
    if (method === 'PUT' && !points) {
      collections.set(name, { size: body.vectors.size, points: new Map() });
      return ok(true);
    }
    const collection = collections.get(name);
    if (!collection) return [404, { status: { error: `Collection ${name} doesn't exist` } }];
    if (!points) {
      const vectors = { size: collection.size, distance: 'Cosine' };
      return ok({ status: 'green', config: { params: { vectors } } });
    }
    switch (action) {
      case undefined: // upsert
        if (state.readOnly) return [500, { status: { error: 'No space left on device' }, time: 0 }];
        for (const { id, vector } of body.points) {
          if (!UUID.test(id)) return wrong(`${id} is not a valid point ID`);
          if (vector.length !== collection.size)
            return wrong('Wrong input: Vector dimension error');
        }
        for (const { id, ...point } of body.points) collection.points.set(id, point);
        return ok({ status: 'completed' });
      case 'query': {
        const hits = [...collection.points]
          .map(([id, { vector, payload }]) => ({
            id,
            score: cosine(vector, body.query),
            payload: body.with_payload ? payload : null,
          }))
          .filter(({ score }) => score >= (body.score_threshold ?? -1))
          .sort((a, b) => b.score - a.score);
        return ok({ points: hits.slice(0, body.limit) });
      }
      case 'delete':
        for (const id of body.points) {
          if (!UUID.test(id)) return wrong(`${id} is not a valid point ID`);
          collection.points.delete(id);
        }
        return ok({ status: 'completed' });
      case 'count':
        return ok({ count: collection.points.size });
      default:
        return [404];
    }
  }, port);
  return Object.assign(service, { collections, state });
}

export interface ChromaCollection {
  id: string;
  dimension: number | null;
  items: Map<string, { vector: number[]; metadata: Record<string, unknown> | null }>;
}

/** Chroma 1.x: the second version of its API only. */
export async function startChroma() {
  const collections = new Map<string, ChromaCollection>();
  const root = '/api/v2/tenants/default_tenant/databases/default_database/collections';

  const service = await serve((method, path, body) => {
    if (path === '/api/v2/heartbeat') return [200, { 'nanosecond heartbeat': 1 }];
    if (path.startsWith('/api/v1/')) return [410, { error: 'The v1 API is deprecated' }];
    if (!path.startsWith(root)) return [404];
    if (path === root) {
      if (method !== 'POST' || !body.get_or_create) return [409];
      const collection = collections.get(body.name) ?? {
        id: `id-of-${body.name}`,
        dimension: null,
        items: new Map(),
      };
      collections.set(body.name, collection);
      const { id, dimension } = collection;
      const space = body.metadata['hnsw:space'];
      return [200, { id, name: body.name, dimension, configuration_json: { hnsw: { space } } }];
    }
    const [id, action] = path.slice(root.length + 1).split('/');
    const collection = [...collections.values()].find((c) => c.id === id);
    if (!collection) return [404, { error: 'NotFoundError' }];
    const { items } = collection;
    switch (action) {
      case 'upsert':
        for (const [i, vector] of body.embeddings.entries()) {
          collection.dimension ??= vector.length;
          if (vector.length !== collection.dimension) return [400, { error: 'Wrong dimension' }];
          items.set(body.ids[i], { vector, metadata: body.metadatas[i] });
        }
        return [200, {}];
      case 'query': {
        const hits = [...items]
          .map(([id, item]) => ({
            id,
            ...item,
            d: 1 - cosine(item.vector, body.query_embeddings[0]),
          }))
          .sort((a, b) => a.d - b.d)
          .slice(0, body.n_results);
        return [
          200,
          {
            ids: [hits.map((h) => h.id)],
            distances: [hits.map((h) => h.d)],
            metadatas: [hits.map((h) => h.metadata)],
          },
        ];
      }
      case 'delete':
        for (const id of body.ids) items.delete(id);
        return [200, {}];
      case 'count':
        return [200, items.size];
      default:
        return [404];
    }
  });
  return Object.assign(service, { collections });
}

export interface AgnosVector {
  id: string;
  embedding: number[];
  content: string;
  metadata: unknown;
}

/** The `agent_runtime` of the container image. */
export async function startAgnosRuntime() {
  const collections = new Map<string, AgnosVector[]>();
  let lastId = 0;

  const service = await serve((method, path, body) => {
    const [, , , action, name = ''] = path.split('/');
    if (!path.startsWith('/v1/vectors/')) return [404];
    if (action === 'collections' && method === 'GET') {
      const list = [...collections].map(([name, v]) => ({ name, vector_count: v.length }));
      return [200, { collections: list, total: list.length }];
    }
    if (action === 'collections' && method === 'DELETE') {
      return collections.delete(name) ? [200, { status: 'deleted' }] : [404];
    }
    const { collection = 'default' } = body;
    if (action === 'insert') {
      const added: AgnosVector[] = [];
      for (const { embedding, content, metadata } of body.vectors) {
        if (!embedding || content === undefined) return [422, { error: 'missing field' }];
        added.push({ id: `runtime-${++lastId}`, embedding, content, metadata });
      }
      collections.set(collection, [...(collections.get(collection) ?? []), ...added]);
      return [201, { status: 'inserted', count: added.length, ids: added.map((v) => v.id) }];
    }
    if (action === 'search') {
      const vectors = collections.get(collection);
      if (!vectors) return [404, { code: 'collection_not_found' }];
      const results = vectors
        .map(({ embedding, ...v }) => ({ ...v, score: cosine(embedding, body.embedding) }))
        .filter(({ score }) => score >= (body.min_score ?? -1))
        .sort((a, b) => b.score - a.score)
        .slice(0, body.top_k);
      return [200, { collection, results, total: results.length }];
    }
    return [404];
  });
  return Object.assign(service, { collections });
}
