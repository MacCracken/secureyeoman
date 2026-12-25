import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect, fakeCore } from '../test-support/fake-core.js';
import { registerPersonalityResources } from './personality-resources.js';

const FRIDAY = {
  id: 'p1',
  name: 'FRIDAY',
  description: 'A helpful assistant',
  isDefault: true,
  systemPrompt: 'You are FRIDAY.',
  defaultModel: { model: 'claude-sonnet-4-6' },
};

const read = async (uri: string, routes: Record<string, unknown>) => {
  const { client: core } = fakeCore(routes);
  const { client } = await connect((server) => registerPersonalityResources(server, core));
  const { contents } = await client.readResource({ uri });
  return contents[0] as { mimeType: string; text: string };
};

describe('personality resources', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it('reads the active personality', async () => {
    const content = await read('secureyeoman://personality/active', {
      'GET /api/v1/soul/personality': { personality: FRIDAY },
    });
    expect(JSON.parse(content.text).personality.name).toBe('FRIDAY');
  });

  it('reads one personality by its id', async () => {
    const content = await read('secureyeoman://personality/p1', {
      'GET /api/v1/soul/personalities/p1': FRIDAY,
    });
    expect(JSON.parse(content.text)).toEqual(FRIDAY);
  });

  // sy-core answers with the personality itself.
  it.each([[FRIDAY], [{ personality: FRIDAY }]])('reads a prompt as markdown', async (answer) => {
    const content = await read('yeoman://personalities/p1/prompt', {
      'GET /api/v1/soul/personalities/p1': answer,
    });
    expect(content.mimeType).toBe('text/markdown');
    expect(content.text).toMatch(/^---\nname: FRIDAY\n/);
    expect(content.text).toContain('model: claude-sonnet-4-6');
    expect(content.text).toMatch(/\n\nYou are FRIDAY\.$/);
  });
});
