#!/usr/bin/env tsx
/**
 * Prints how many tools the MCP service registers with every group switched on.
 * Used by update-stats.sh: the tools are registered in code, so only running it counts them.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpServiceConfigSchema } from '../packages/shared/src/index.js';
import { CoreApiClient } from '../packages/mcp/src/core-client.js';
import { registerAllTools, type ToolMiddleware } from '../packages/mcp/src/tools/index.js';

const groups = Object.keys(McpServiceConfigSchema.shape).filter((key) => key.startsWith('expose'));
const config = McpServiceConfigSchema.parse({
  ...Object.fromEntries(groups.map((key) => [key, true])),
  // Registers every scanner by name; switched on, only those installed here.
  exposeSecurityTools: false,
  allowedPaths: [],
  tokenSecret: 'only-to-satisfy-the-configuration',
  coreUrl: 'http://127.0.0.1:1',
});

const server = new McpServer({ name: 'count', version: '0' });
// No tool is called, so the middleware has nothing to do.
const middleware = {} as ToolMiddleware;
const core = new CoreApiClient({ coreUrl: config.coreUrl, apiKey: 'none' });
await registerAllTools(server, core, config, middleware);

const [toServer, toClient] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: 'count', version: '0' });
await Promise.all([server.connect(toServer), client.connect(toClient)]);
const { tools } = await client.listTools();
console.log(tools.length);
process.exit(0);
