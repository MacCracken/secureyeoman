import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect, fakeCore, type SeenRequest } from '../test-support/fake-core.js';
import { registerSoulPrompts } from './soul-prompts.js';

const compose = async (routes: Record<string, unknown>, args: Record<string, string> = {}) => {
  const { client: core } = fakeCore(routes);
  const { client } = await connect((server) => registerSoulPrompts(server, core));
  const { messages } = await client.getPrompt({
    name: 'secureyeoman:compose-prompt',
    arguments: args,
  });
  return (messages[0]?.content as { text: string }).text;
};

// sy-core: no preview; a personality by id comes without a wrapper.
const SY_CORE = {
  'GET /api/v1/soul/personality': { personality: { name: 'Active', systemPrompt: 'I am active' } },
  'GET /api/v1/soul/personalities/p2': { name: 'Second', systemPrompt: 'I am the second' },
};

describe('secureyeoman:compose-prompt', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it('returns the prompt of the active personality', async () => {
    expect(await compose(SY_CORE)).toBe('I am active');
  });

  it('returns the prompt of the personality asked for', async () => {
    expect(await compose(SY_CORE, { personalityId: 'p2' })).toBe('I am the second');
  });

  it('prefers the prompt that the gateway composes for that personality', async () => {
    const preview = ({ query }: SeenRequest) => ({ prompt: `Composed for ${query.personalityId}` });
    const routes = { ...SY_CORE, 'GET /api/v1/soul/prompt/preview': preview };
    expect(await compose(routes, { personalityId: 'p2' })).toBe('Composed for p2');
  });

  it('does not invent a prompt when core fails', async () => {
    const failing = () => Response.json({ error: 'Database not available' }, { status: 503 });
    await expect(compose({ 'GET /api/v1/soul/prompt/preview': failing })).rejects.toThrow(
      'Database not available'
    );
    await expect(compose({ 'GET /api/v1/soul/personality': failing })).rejects.toThrow(
      'Database not available'
    );
  });

  it('says so when no personality is active', async () => {
    await expect(
      compose({ 'GET /api/v1/soul/personality': { personality: null } })
    ).rejects.toThrow('No personality is active');
  });
});
