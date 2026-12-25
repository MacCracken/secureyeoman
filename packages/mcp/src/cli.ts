#!/usr/bin/env node
/* eslint-disable no-console -- the CLI reports to the operator on stderr */

/**
 * CLI entry point for the SecureYeoman MCP service.
 *
 * The `runMcpServer()` export allows this to be called as a subcommand
 * from the core `secureyeoman mcp-server` CLI (Phase 22 single binary).
 */

import { loadConfig, enrichConfigWithSecrets } from './config/config.js';
import { McpServiceServer } from './server.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CoreApiClient } from './core-client.js';
import { registerAllTools } from './tools/index.js';
import { registerAllResources } from './resources/index.js';
import { registerAllPrompts } from './prompts/index.js';
import { createRateLimiter } from './middleware/rate-limiter.js';
import { createInputValidator } from './middleware/input-validator.js';
import { createAuditLogger } from './middleware/audit-logger.js';
import { createSecretRedactor } from './middleware/secret-redactor.js';
import { MCP_VERSION } from './utils/version.js';

/** How long to wait before asking again whether core is up (ms). */
const CORE_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];

/** Both cores ignore a shorter key and refuse every call that carries it. */
const MIN_API_KEY_LENGTH = 32;

/** stdout belongs to the protocol when the transport is stdio. */
function log(message: string): void {
  console.error(`[secureyeoman-mcp] ${message}`);
}

/**
 * Wait until core answers: the two services usually start together. If it does
 * not, McpServiceServer.start() ends the start with that reason.
 */
async function waitForCore(coreClient: CoreApiClient, coreUrl: string): Promise<void> {
  for (const delay of CORE_RETRY_DELAYS_MS) {
    if (await coreClient.healthCheck()) return;
    log(`waiting for core at ${coreUrl}`);
    await new Promise((r) => setTimeout(r, delay));
  }
}

/**
 * Start the MCP server. Returns an exit code (0 = success).
 * Can be called programmatically from the core CLI's `mcp-server` subcommand.
 */
export async function runMcpServer(_argv: string[] = []): Promise<number> {
  let config = loadConfig();

  if (!config.enabled) {
    log('MCP service is disabled (MCP_ENABLED=false)');
    return 0;
  }

  // The operator gives core and this service the same key.
  const apiKey = process.env.MCP_CORE_API_KEY?.trim();
  if (!apiKey) {
    log(
      'MCP_CORE_API_KEY is not set. Generate a key with "openssl rand -hex 32" and set the same value for core and for the MCP service'
    );
    return 1;
  }
  if (apiKey.length < MIN_API_KEY_LENGTH) {
    log(
      `MCP_CORE_API_KEY has ${apiKey.length} characters, but core accepts none under ${MIN_API_KEY_LENGTH}. Generate a key with "openssl rand -hex 32" and set the same value for core and for the MCP service`
    );
    return 1;
  }

  const coreClient = new CoreApiClient({
    coreUrl: config.coreUrl,
    apiKey,
  });

  if (config.transport !== 'stdio') await waitForCore(coreClient, config.coreUrl);

  // Enrich config with secrets from core's SecretsManager (env vars take precedence)
  config = await enrichConfigWithSecrets(config, coreClient);

  // stdio transport mode — no HTTP server needed
  if (config.transport === 'stdio') {
    const mcpServer = new McpServer({
      name: 'secureyeoman-mcp',
      version: MCP_VERSION,
    });

    const rateLimiter = createRateLimiter(config.rateLimitPerTool);
    const inputValidator = createInputValidator();
    const auditLogger = createAuditLogger(coreClient);
    const secretRedactor = createSecretRedactor();

    await registerAllTools(mcpServer, coreClient, config, {
      rateLimiter,
      inputValidator,
      auditLogger,
      secretRedactor,
    });
    registerAllResources(mcpServer, coreClient);
    registerAllPrompts(mcpServer, coreClient);

    const transport = new StdioServerTransport();
    await mcpServer.server.connect(transport);
    log('stdio transport started');

    // Block until the transport closes
    await new Promise<void>((resolve) => {
      transport.onclose = resolve;
    });
    return 0;
  }

  // HTTP-based transport modes (streamable-http, sse)
  const server = new McpServiceServer({ config, coreClient });

  // Graceful shutdown
  const shutdown = async (signal: string): Promise<void> => {
    log(`${signal} received, shutting down...`);
    await server.stop();
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    await server.start();
    log(`MCP service started on ${config.host}:${config.port} (${config.transport})`);
  } catch (err) {
    log(`Failed to start: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  // Block until SIGINT/SIGTERM
  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  return 0;
}

// Direct execution entry point
if (import.meta.url === `file://${process.argv[1]}`) {
  runMcpServer(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error('[secureyeoman-mcp] Fatal:', err);
      process.exit(1);
    });
}
