/**
 * Knowledge Base Tools — MCP tools for the document-oriented knowledge platform.
 *
 * Phase 82 — Knowledge Base & RAG Platform
 *
 * kb_search        — Semantic search across knowledge base (documents + entries)
 * kb_add_document  — Ingest a URL or raw text into the knowledge base
 * kb_list_documents — List all ingested documents
 * kb_delete_document — Delete a document and all its chunks
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpServiceConfig } from '@secureyeoman/shared';
import type { CoreApiClient } from '../core-client.js';
import type { ToolMiddleware } from './index.js';
import { wrapToolHandler, jsonResponse, errorResponse, pathSegment } from './tool-utils.js';
import type { ToolResult } from './tool-utils.js';

const KB_DISABLED_MSG =
  'Knowledge Base tools are disabled. Set MCP_EXPOSE_KNOWLEDGE_BASE=true to enable them.';

interface IngestResult {
  document: { status: string; errorMessage?: string | null };
}

/** Core records a document that it could not index too, and then says so in its status. */
export function ingestedResponse(result: IngestResult): ToolResult {
  if (result.document.status !== 'error') return jsonResponse(result);
  return errorResponse(
    `The document was not indexed: ${result.document.errorMessage ?? 'core gives no reason'}`
  );
}

export function registerKnowledgeBaseTools(
  server: McpServer,
  client: CoreApiClient,
  config: McpServiceConfig,
  middleware: ToolMiddleware
): void {
  // ── kb_search ────────────────────────────────────────────────────────────
  server.tool(
    'kb_search',
    'Semantic search across the knowledge base (documents + entries). Returns chunks ranked by relevance.',
    {
      query: z.string().min(1).describe('Search query'),
      personalityId: z.string().optional().describe('Scope search to a specific personality'),
      topK: z.number().int().min(1).max(50).default(5).describe('Number of results to return'),
      minScore: z
        .number()
        .min(0)
        .max(1)
        .default(0.6)
        .describe('Minimum relevance score threshold (0–1)'),
    },
    wrapToolHandler('kb_search', middleware, async ({ query, personalityId, topK, minScore }) => {
      if (!config.exposeKnowledgeBase) return errorResponse(KB_DISABLED_MSG);
      const params: Record<string, string> = {
        query,
        type: 'knowledge',
        limit: String(topK),
        threshold: String(minScore),
      };
      if (personalityId) params.personalityId = personalityId;

      const result = await client.get('/api/v1/brain/search/similar', params);
      return jsonResponse(result);
    })
  );

  // ── kb_add_document ──────────────────────────────────────────────────────
  server.tool(
    'kb_add_document',
    'Ingest a URL or raw text into the knowledge base. If content starts with http/https, it is fetched as a web page; otherwise it is stored as plain text.',
    {
      content: z
        .string()
        .min(1)
        .describe('URL (http/https) to crawl or raw text to add to the knowledge base'),
      title: z.string().optional().describe('Optional title for the document'),
      personalityId: z
        .string()
        .optional()
        .describe('Scope document to a specific personality (omit for global)'),
      visibility: z
        .enum(['private', 'shared'])
        .default('private')
        .describe("Visibility: 'private' (personality-scoped) or 'shared' (accessible to all)"),
    },
    wrapToolHandler(
      'kb_add_document',
      middleware,
      async ({ content, title, personalityId, visibility }) => {
        if (!config.exposeKnowledgeBase) return errorResponse(KB_DISABLED_MSG);
        let result: IngestResult;

        if (content.startsWith('http://') || content.startsWith('https://')) {
          result = await client.post('/api/v1/brain/documents/ingest-url', {
            url: content,
            personalityId,
            visibility,
          });
        } else {
          result = await client.post('/api/v1/brain/documents/ingest-text', {
            text: content,
            title: title ?? 'Untitled',
            personalityId,
            visibility,
          });
        }

        return ingestedResponse(result);
      }
    )
  );

  // ── kb_list_documents ────────────────────────────────────────────────────
  server.tool(
    'kb_list_documents',
    'List all documents ingested into the knowledge base.',
    {
      personalityId: z
        .string()
        .optional()
        .describe('Filter by personality (omit for all documents)'),
      visibility: z
        .enum(['private', 'shared'])
        .optional()
        .describe("Filter by visibility: 'private' or 'shared'"),
    },
    wrapToolHandler('kb_list_documents', middleware, async ({ personalityId, visibility }) => {
      if (!config.exposeKnowledgeBase) return errorResponse(KB_DISABLED_MSG);
      const params: Record<string, string> = {};
      if (personalityId) params.personalityId = personalityId;
      if (visibility) params.visibility = visibility;

      const result = await client.get('/api/v1/brain/documents', params);
      return jsonResponse(result);
    })
  );

  // ── kb_delete_document ───────────────────────────────────────────────────
  server.tool(
    'kb_delete_document',
    'Delete a document from the knowledge base and remove all its indexed chunks.',
    {
      id: z.string().min(1).describe('Document ID to delete'),
    },
    wrapToolHandler('kb_delete_document', middleware, async ({ id }) => {
      if (!config.exposeKnowledgeBase) return errorResponse(KB_DISABLED_MSG);
      await client.delete(`/api/v1/brain/documents/${pathSegment(id)}`);
      return jsonResponse({ success: true, deleted: id });
    })
  );
}
