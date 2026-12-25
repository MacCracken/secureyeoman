/**
 * Brain Tools — knowledge search/get/store, memory recall.
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpServiceConfig } from '@secureyeoman/shared';
import type { CoreApiClient } from '../core-client.js';
import type { ToolMiddleware } from './index.js';
import { wrapToolHandler, jsonResponse, registerDisabledStub, pathSegment } from './tool-utils.js';

export function registerBrainTools(
  server: McpServer,
  client: CoreApiClient,
  config: McpServiceConfig,
  middleware: ToolMiddleware
): void {
  server.registerTool(
    'knowledge_search',
    {
      description: 'Search brain knowledge by query',
      inputSchema: {
        query: z.string().describe('Search query'),
        limit: z.number().int().min(1).max(100).default(10).describe('Max results'),
      },
    },
    wrapToolHandler('knowledge_search', middleware, async (args) => {
      const result = await client.get('/api/v1/brain/knowledge', {
        q: args.query, // sy-core
        search: args.query, // the TypeScript gateway
        limit: String(args.limit),
      });
      return jsonResponse(result);
    })
  );

  server.registerTool(
    'knowledge_get',
    {
      description: 'Get a specific knowledge entry by ID',
      inputSchema: { id: z.string().describe('Knowledge entry ID') },
    },
    wrapToolHandler('knowledge_get', middleware, async (args) => {
      const result = await client.get(`/api/v1/brain/knowledge/${pathSegment(args.id)}`);
      return jsonResponse(result);
    })
  );

  server.registerTool(
    'knowledge_store',
    {
      description: 'Store new knowledge in the brain',
      inputSchema: {
        content: z.string().describe('Knowledge content'),
        type: z
          .string()
          .describe('Topic or type to file it under (e.g., fact, procedure, reference)'),
        source: z.string().default('mcp').describe('Source of the knowledge'),
      },
    },
    wrapToolHandler('knowledge_store', middleware, async (args) => {
      const result = await client.post('/api/v1/brain/knowledge', {
        topic: args.type,
        content: args.content,
        source: args.source,
      });
      return jsonResponse(result);
    })
  );

  server.registerTool(
    'memory_recall',
    {
      description: 'Recall relevant memories by query',
      inputSchema: {
        query: z.string().describe('Memory recall query'),
        types: z.array(z.string()).optional().describe('Filter by memory types'),
      },
    },
    wrapToolHandler('memory_recall', middleware, async (args) => {
      // The gateway finds nothing for a list of types, so ask for one at a time.
      const types = args.types?.length ? [...new Set(args.types)] : [''];
      const answers = await Promise.all(
        types.map((type) =>
          client.get<{ memories: unknown[] }>('/api/v1/brain/memories', {
            search: args.query,
            ...(type && { type }),
          })
        )
      );
      return jsonResponse({ memories: answers.flatMap(({ memories }) => memories) });
    })
  );

  // Cognitive Memory tools (Phase 124)

  if (!config.exposeCognitiveMemory) {
    registerDisabledStub(
      server,
      middleware,
      'memory_activation_stats',
      'Cognitive memory tools are disabled. Set MCP_EXPOSE_COGNITIVE_MEMORY=true to enable them.'
    );
    return;
  }

  server.registerTool(
    'memory_activation_stats',
    {
      description:
        'Get cognitive memory activation stats — top activated memories/documents, association count, and 7-day access trend',
      inputSchema: {
        personalityId: z.string().optional().describe('Filter stats by personality ID'),
      },
    },
    wrapToolHandler('memory_activation_stats', middleware, async (args) => {
      const query: Record<string, string> = {};
      if (args.personalityId) query.personalityId = args.personalityId;
      const result = await client.get('/api/v1/brain/cognitive-stats', query);
      return jsonResponse(result);
    })
  );

  server.registerTool(
    'memory_associations',
    {
      description:
        'Get Hebbian associative links for a memory or document — shows co-retrieved items and their weights',
      inputSchema: {
        itemId: z.string().describe('Memory or document ID to get associations for'),
        limit: z.number().int().min(1).max(100).default(20).describe('Max associations to return'),
        minWeight: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe('Minimum association weight filter'),
      },
    },
    wrapToolHandler('memory_associations', middleware, async (args) => {
      const query: Record<string, string> = { limit: String(args.limit) };
      if (args.minWeight != null) query.minWeight = String(args.minWeight);
      const result = await client.get(
        `/api/v1/brain/associations/${pathSegment(args.itemId)}`,
        query
      );
      return jsonResponse(result);
    })
  );
}
