import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect, fakeCore } from '../test-support/fake-core.js';
import { registerKnowledgeResources } from './knowledge-resources.js';

const read = async (uri: string, routes: Record<string, unknown>) => {
  const { client: core, requests } = fakeCore(routes);
  const { client } = await connect((server) => registerKnowledgeResources(server, core));
  const { contents } = await client.readResource({ uri });
  return { content: contents[0] as { mimeType: string; text: string }, requests };
};

describe('knowledge resources', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it('reads the whole knowledge', async () => {
    const { content } = await read('secureyeoman://knowledge/all', {
      'GET /api/v1/brain/knowledge': { knowledge: [{ id: 'k1' }] },
    });
    expect(content.mimeType).toBe('application/json');
    expect(JSON.parse(content.text)).toEqual({ knowledge: [{ id: 'k1' }] });
  });

  it('reads one entry by its id', async () => {
    const { content } = await read('secureyeoman://knowledge/k1', {
      'GET /api/v1/brain/knowledge/k1': { knowledge: { id: 'k1', content: 'tea' } },
    });
    expect(JSON.parse(content.text)).toEqual({ knowledge: { id: 'k1', content: 'tea' } });
  });

  it('does not let an id lead to another route', async () => {
    await expect(
      read('secureyeoman://knowledge/..%2F..%2Fmcp%2Fservers', {
        'GET /api/v1/mcp/servers': { servers: ['secret'] },
      })
    ).rejects.toThrow('This core does not offer this function');
  });

  it('passes the refusal of core on', async () => {
    await expect(
      read('secureyeoman://knowledge/k9', {
        'GET /api/v1/brain/knowledge/k9': Response.json(
          { error: 'Knowledge entry not found' },
          { status: 404 }
        ),
      })
    ).rejects.toThrow('Knowledge entry not found');
  });
});
