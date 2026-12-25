/**
 * mcp-server Command — Starts the MCP server as a core subcommand.
 *
 * Allows the single binary to serve the MCP protocol without a separate
 * secureyeoman-mcp binary on PATH.
 *
 */

import type { Command, CommandContext } from '../router.js';
import { extractBoolFlag, extractFlag } from '../utils.js';

const USAGE = `
Usage: secureyeoman mcp-server [options]

Options:
      --transport <name>  streamable-http or stdio (default: MCP_TRANSPORT, or streamable-http)
      --host <host>       Host to listen on (default: MCP_HOST, or 127.0.0.1)
      --port <port>       Port to listen on (default: MCP_PORT, or 3001)
  -h, --help              Show this help

Environment:
  MCP_CORE_API_KEY   Key that the server has too, at least 32 characters (required)
  MCP_CORE_URL       URL of the server (default: http://127.0.0.1:18789)
`;

/**
 * The MCP service takes its settings from the environment only. It would start
 * on its default port when the port is not a number.
 */
const FLAGS = {
  transport: { envVar: 'MCP_TRANSPORT', valid: /^(streamable-http|stdio)$/ },
  host: { envVar: 'MCP_HOST', valid: /./ },
  port: { envVar: 'MCP_PORT', valid: /^\d+$/ },
};

export const mcpServerCommand: Command = {
  name: 'mcp-server',
  description: 'Start the MCP (Model Context Protocol) server',
  usage: 'secureyeoman mcp-server [options]',

  async run(ctx: CommandContext): Promise<number> {
    const help = extractBoolFlag(ctx.argv, 'help', 'h');
    if (help.value) {
      ctx.stdout.write(USAGE + '\n');
      return 0;
    }

    let argv = help.rest;
    for (const [flag, { envVar, valid }] of Object.entries(FLAGS)) {
      const { value, rest } = extractFlag(argv, flag);
      if (value !== undefined) {
        if (!valid.test(value)) {
          ctx.stderr.write(`Invalid value for --${flag}: ${value}\n${USAGE}\n`);
          return 1;
        }
        process.env[envVar] = value;
      }
      argv = rest;
    }
    if (argv.length > 0) {
      ctx.stderr.write(`Unknown option: ${argv[0]}\n${USAGE}\n`);
      return 1;
    }

    // Lazy import so the core binary doesn't load MCP deps unless this command is used
    let runMcpServer: () => Promise<number>;
    try {
      const mcpCli = await import('@secureyeoman/mcp/cli');
      runMcpServer = mcpCli.runMcpServer;
    } catch {
      ctx.stderr.write(
        'Error: @secureyeoman/mcp package is not available in this build.\n' +
          'Install it with: npm install @secureyeoman/mcp\n'
      );
      return 1;
    }

    return runMcpServer();
  },
};
