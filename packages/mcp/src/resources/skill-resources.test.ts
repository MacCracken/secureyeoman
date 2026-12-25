import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect, fakeCore, type SeenRequest } from '../test-support/fake-core.js';
import { registerSkillResources } from './skill-resources.js';

const REVIEW = {
  id: 's3',
  name: 'code-review',
  description: 'Reviews code',
  instructions: 'Look for bugs.',
  source: 'builtin',
  useWhen: 'User asks for a review',
};
const SKILLS = [{ id: 's1' }, { id: 's2' }, REVIEW, { id: 's4', name: 'bare' }];

/** Core hands out at most two skills at a time. */
const listSkills = ({ query }: SeenRequest) => {
  const offset = Number(query.offset);
  return { skills: SKILLS.slice(offset, offset + 2), total: SKILLS.length };
};

const read = async (uri: string) => {
  const { client: core } = fakeCore({ 'GET /api/v1/soul/skills': listSkills });
  const { client } = await connect((server) => registerSkillResources(server, core));
  const { contents } = await client.readResource({ uri });
  return contents[0] as { mimeType: string; text: string };
};

describe('skill resource', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it('finds a skill on a later page and returns it as markdown', async () => {
    const content = await read('yeoman://skills/s3');
    expect(content.mimeType).toBe('text/markdown');
    expect(content.text).toContain('name: code-review');
    expect(content.text).toContain('source: builtin');
    expect(content.text).toMatch(/\n\nLook for bugs\.$/);
  });

  it('fills in what a skill does not say', async () => {
    const { text } = await read('yeoman://skills/s4');
    expect(text).toContain('status: active');
    expect(text).toContain('routing: fuzzy');
  });

  it('says that a skill does not exist', async () => {
    await expect(read('yeoman://skills/s9')).rejects.toThrow('Skill s9 not found');
  });
});
