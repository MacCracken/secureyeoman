/**
 * Knowledge Resources — secureyeoman://knowledge/all, secureyeoman://knowledge/{id}
 */

import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CoreApiClient } from '../core-client.js';
import { idSegment } from './id-segment.js';

export function registerKnowledgeResources(server: McpServer, client: CoreApiClient): void {
  server.resource(
    'knowledge-all',
    'secureyeoman://knowledge/all',
    { description: 'All knowledge entries', mimeType: 'application/json' },
    async () => {
      const result = await client.get('/api/v1/brain/knowledge');
      return {
        contents: [
          {
            uri: 'secureyeoman://knowledge/all',
            mimeType: 'application/json',
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    }
  );

  server.resource(
    'knowledge-entry',
    new ResourceTemplate('secureyeoman://knowledge/{id}', { list: undefined }),
    { description: 'A specific knowledge entry', mimeType: 'application/json' },
    async (uri, variables) => {
      const result = await client.get(`/api/v1/brain/knowledge/${idSegment(variables)}`);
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
}
