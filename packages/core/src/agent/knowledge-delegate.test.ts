import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { localServer, type LocalServer } from './__tests__/local-server.js';
import { KnowledgeDelegate } from './knowledge-delegate.js';

const MEMORIES = [
  { id: 'm1', type: 'semantic', content: 'first memory', source: 'chat', importance: 0.9 },
  { id: 'm2', type: 'episodic', content: 'second memory', source: 'chat', importance: 0.2 },
];
const KNOWLEDGE = [
  { id: 'k1', topic: 'ports', content: 'first entry', source: 'docs', confidence: 0.8 },
];

let parent: LocalServer;
let delegate: KnowledgeDelegate;
beforeEach(async () => {
  // The routes that both servers have
  parent = await localServer(({ route, query, headers, body }) => {
    if (headers['x-api-key'] !== 'sck_1') return Response.json({}, { status: 401 });
    const type = query.get('type');
    switch (route) {
      case 'GET /api/v1/brain/memories':
        return { memories: MEMORIES.filter((m) => !type || m.type === type) };
      case 'GET /api/v1/brain/knowledge':
        return { knowledge: KNOWLEDGE };
      case 'POST /api/v1/brain/memories':
        return Response.json({ memory: body }, { status: 201 });
      default:
        return undefined;
    }
  });
  delegate = new KnowledgeDelegate({ parentUrl: `${parent.url}/`, registrationToken: 'sck_1' });
});
afterEach(async () => {
  await parent.close();
});

describe('query', () => {
  it('finds memories and knowledge, the best of each first', async () => {
    const { results } = await delegate.query({ query: 'ports', personalityId: 'p1' });
    expect(results.map((r) => r.content)).toEqual(['first memory', 'first entry', 'second memory']);
    expect(results[0]).toMatchObject({ source: 'chat', type: 'semantic', metadata: { id: 'm1' } });
    expect(results[1]).toMatchObject({
      source: 'docs',
      type: 'knowledge',
      metadata: { topic: 'ports', confidence: 0.8 },
    });
    for (const { route, query } of parent.requests) {
      // sy-core calls the search in the knowledge `q`.
      expect(query.get(route.endsWith('knowledge') ? 'q' : 'search')).toBe('ports');
      expect(query.get('search')).toBe('ports');
      expect(query.get('personalityId')).toBe('p1');
    }
  });

  it('looks only where it is told to, and returns no more than asked for', async () => {
    const contents = async (types: string[], limit?: number) =>
      (await delegate.query({ query: 'x', types, limit })).results.map((r) => r.content);
    expect(await contents(['episodic'])).toEqual(['second memory']);
    expect(await contents(['knowledge'])).toEqual(['first entry']);
    expect(await contents(['episodic', 'knowledge'], 1)).toEqual(['second memory']);
  });

  it('does not take a refusal for an empty result', async () => {
    const refused = new KnowledgeDelegate({ parentUrl: parent.url, registrationToken: 'sck_2' });
    await expect(refused.query({ query: 'x' })).rejects.toThrow('(401)');
    await parent.close();
    await expect(delegate.query({ query: 'x' })).rejects.toThrow();
  });
});

describe('remember', () => {
  const memory = { type: 'semantic', content: 'c', source: 'agent' };

  it('stores a memory on the parent', async () => {
    expect(await delegate.remember(memory)).toBe(true);
    expect(parent.requests[0]!.body).toEqual(memory);
  });

  it('is not fatal when it fails', async () => {
    const refused = new KnowledgeDelegate({ parentUrl: parent.url });
    expect(await refused.remember(memory)).toBe(false);
    await parent.close();
    expect(await delegate.remember(memory)).toBe(false);
  });
});
