/**
 * Soul Tools — personality get/switch, skill list.
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CoreApiClient } from '../core-client.js';
import type { ToolMiddleware } from './index.js';
import { wrapToolHandler, jsonResponse, pathSegment } from './tool-utils.js';

export function registerSoulTools(
  server: McpServer,
  client: CoreApiClient,
  middleware: ToolMiddleware
): void {
  server.registerTool(
    'personality_get',
    {
      description: 'Get the active personality configuration',
      inputSchema: {},
    },
    wrapToolHandler('personality_get', middleware, async () => {
      const result = await client.get('/api/v1/soul/personality');
      return jsonResponse(result);
    })
  );

  server.registerTool(
    'personality_switch',
    {
      description: 'Switch the active personality',
      inputSchema: { id: z.string().describe('Personality ID to activate') },
    },
    wrapToolHandler('personality_switch', middleware, async (args) => {
      const result = await client.post(
        `/api/v1/soul/personalities/${pathSegment(args.id)}/activate`
      );
      return jsonResponse(result);
    })
  );

  server.registerTool(
    'skill_list',
    {
      description: 'List available skills',
      inputSchema: { status: z.string().optional().describe('Filter by status') },
    },
    wrapToolHandler('skill_list', middleware, async (args) => {
      const query: Record<string, string> = {};
      if (args.status) query.status = args.status;
      const result = await client.get('/api/v1/soul/skills', query);
      return jsonResponse(result);
    })
  );
}
