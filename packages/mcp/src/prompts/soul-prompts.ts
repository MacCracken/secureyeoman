/**
 * Soul Prompts — secureyeoman:compose-prompt
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CoreApiError, type CoreApiClient } from '../core-client.js';
import { pathSegment } from '../tools/tool-utils.js';

interface Personality {
  name: string;
  systemPrompt: string;
}

/** The prompt that the TypeScript gateway composes; undefined from sy-core, which does not. */
async function composedPrompt(client: CoreApiClient, id?: string): Promise<string | undefined> {
  try {
    const { prompt } = await client.get<{ prompt: string }>(
      '/api/v1/soul/prompt/preview',
      id ? { personalityId: id } : undefined
    );
    return prompt;
  } catch (err) {
    if (err instanceof CoreApiError && err.statusCode === 404) return undefined;
    throw err;
  }
}

async function systemPrompt(client: CoreApiClient, id?: string): Promise<string> {
  if (id) {
    const { systemPrompt } = await client.get<Personality>(
      `/api/v1/soul/personalities/${pathSegment(id)}`
    );
    return systemPrompt;
  }
  const { personality } = await client.get<{ personality: Personality | null }>(
    '/api/v1/soul/personality'
  );
  if (!personality) throw new Error('No personality is active');
  return personality.systemPrompt;
}

export function registerSoulPrompts(server: McpServer, client: CoreApiClient): void {
  server.prompt(
    'secureyeoman:compose-prompt',
    'The system prompt of a personality, with its Spirit and Brain context where core composes it',
    { personalityId: z.string().optional().describe('Personality ID (uses active if omitted)') },
    async ({ personalityId }) => {
      const text =
        (await composedPrompt(client, personalityId)) ??
        (await systemPrompt(client, personalityId));
      return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] };
    }
  );
}
