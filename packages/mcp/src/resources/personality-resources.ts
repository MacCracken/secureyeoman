/**
 * Personality Resources — secureyeoman://personality/active, secureyeoman://personality/{id},
 * yeoman://personalities/{id}/prompt
 */

import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CoreApiClient } from '../core-client.js';

import { buildFrontMatter } from '../utils/front-matter.js';
import { idSegment } from './id-segment.js';

export function registerPersonalityResources(server: McpServer, client: CoreApiClient): void {
  server.resource(
    'personality-active',
    'secureyeoman://personality/active',
    { description: 'Current personality configuration', mimeType: 'application/json' },
    async () => {
      const result = await client.get('/api/v1/soul/personality');
      return {
        contents: [
          {
            uri: 'secureyeoman://personality/active',
            mimeType: 'application/json',
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    }
  );

  server.resource(
    'personality-entry',
    new ResourceTemplate('secureyeoman://personality/{id}', { list: undefined }),
    { description: 'A specific personality', mimeType: 'application/json' },
    async (uri, variables) => {
      const result = await client.get(`/api/v1/soul/personalities/${idSegment(variables)}`);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    }
  );

  server.resource(
    'personality-prompt',
    new ResourceTemplate('yeoman://personalities/{id}/prompt', { list: undefined }),
    {
      description:
        'Personality system prompt as text/markdown with YAML front matter for agent-to-agent discovery',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      const result = await client.get(`/api/v1/soul/personalities/${idSegment(variables)}`);
      const raw = result as Record<string, unknown>;
      const p = (raw.personality ?? raw) as Record<string, unknown>;
      const systemPrompt = (p.systemPrompt as string) ?? '';
      const frontMatter = buildFrontMatter({
        name: p.name as string,
        description: (p.description as string | undefined) ?? '',
        isDefault: String(p.isDefault ?? false),
        model:
          ((p.defaultModel as Record<string, unknown> | undefined)?.model as string | undefined) ??
          'default',
        tokens: Math.ceil(systemPrompt.length / 4),
      });
      return {
        contents: [{ uri: uri.href, mimeType: 'text/markdown', text: frontMatter + systemPrompt }],
      };
    }
  );
}
