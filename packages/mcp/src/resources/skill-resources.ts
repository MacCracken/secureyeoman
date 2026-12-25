/**
 * Skill Resources — yeoman://skills/{id}
 *
 * Serves skill definitions as text/markdown with YAML front matter so external
 * agents can discover and consume YEOMAN skills efficiently.
 */

import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CoreApiClient } from '../core-client.js';

import { buildFrontMatter } from '../utils/front-matter.js';

/** Core has no route for a single skill, so look through its list. */
async function findSkill(
  client: CoreApiClient,
  id: string
): Promise<Record<string, unknown> | undefined> {
  let offset = 0;
  for (;;) {
    const { skills, total } = await client.get<{
      skills: Record<string, unknown>[];
      total: number;
    }>('/api/v1/soul/skills', { limit: '1000', offset: String(offset) });
    const found = skills.find((skill) => skill.id === id);
    offset += skills.length;
    if (found || skills.length === 0 || offset >= total) return found;
  }
}

export function registerSkillResources(server: McpServer, client: CoreApiClient): void {
  server.resource(
    'skill-markdown',
    new ResourceTemplate('yeoman://skills/{id}', { list: undefined }),
    {
      description:
        'Skill definition as text/markdown with YAML front matter for agent-to-agent skill discovery',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      const id = decodeURIComponent(String(variables.id));
      const skill = await findSkill(client, id);
      if (!skill) throw new Error(`Skill ${id} not found`);

      const instructions = (skill.instructions as string) ?? '';
      const frontMatter = buildFrontMatter({
        name: skill.name as string,
        description: (skill.description as string | undefined) ?? '',
        source: (skill.source as string | undefined) ?? 'local',
        status: (skill.status as string | undefined) ?? 'active',
        routing: (skill.routing as string | undefined) ?? 'fuzzy',
        useWhen: (skill.useWhen as string | undefined) ?? '',
        doNotUseWhen: (skill.doNotUseWhen as string | undefined) ?? '',
        successCriteria: (skill.successCriteria as string | undefined) ?? '',
        tokens: Math.ceil(instructions.length / 4),
      });

      return {
        contents: [{ uri: uri.href, mimeType: 'text/markdown', text: frontMatter + instructions }],
      };
    }
  );
}
