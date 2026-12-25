/**
 * Scraper Command — Manage web scraping and MCP tools.
 */

import type { McpServerConfig, McpToolDef } from '@secureyeoman/shared';
import type { McpFeatureConfig } from '../../mcp/storage.js';
import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  formatCount,
  formatTable,
  apiCall,
  apiErrorMessage,
} from '../utils.js';

/**
 * What the MCP config says about the web. The rest is for other tools, and among it
 * the server sends stored tokens, which must not get into a terminal or a log.
 */
const WEB_SETTINGS = [
  'exposeWeb',
  'exposeWebScraping',
  'exposeWebSearch',
  'exposeBrowser',
  'allowedUrls',
  'webRateLimitPerMinute',
  'proxyEnabled',
  'proxyProviders',
  'proxyStrategy',
  'proxyDefaultCountry',
  'respectContentSignal',
] as const satisfies (keyof McpFeatureConfig)[];

export const scraperCommand: Command = {
  name: 'scraper',
  aliases: ['sc'],
  description: 'Manage web scraping and MCP web tools',
  usage: 'secureyeoman scraper <config|tools|servers>',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value) {
      ctx.stdout.write(`
Usage: ${this.usage}

Commands:
  config            Show MCP scraper/web tools configuration
  tools             List available MCP web tools (scraper, search, browser)
  servers           List MCP servers

Options:
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  -h, --help        Show this help
`);
      return 0;
    }
    argv = helpResult.rest;

    const { baseUrl, token, json, rest: argvAfterFlags } = extractCommonFlags(argv);
    argv = argvAfterFlags;
    const subcommand = argv[0];

    try {
      if (!subcommand || subcommand === 'config') {
        const result = await apiCall(baseUrl, '/api/v1/mcp/config', { token });
        if (!result.ok) {
          ctx.stderr.write(`Failed to fetch config: ${apiErrorMessage(result)}\n`);
          return 1;
        }
        const config = result.data as McpFeatureConfig;
        const settings = Object.fromEntries(WEB_SETTINGS.map((key) => [key, config[key]]));
        if (!json) ctx.stdout.write('\nMCP Scraper Configuration:\n');
        ctx.stdout.write(JSON.stringify(settings, null, 2) + '\n');
      } else if (subcommand === 'tools') {
        const result = await apiCall(baseUrl, '/api/v1/mcp/tools', { token });
        if (!result.ok) {
          ctx.stderr.write(`Failed to fetch tools: ${apiErrorMessage(result)}\n`);
          return 1;
        }
        if (json) {
          ctx.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
          return 0;
        }
        const { tools } = result.data as { tools: McpToolDef[] };
        const webTools = tools.filter((t) => /^(web|browser)_/.test(t.name));
        if (webTools.length === 0) {
          ctx.stdout.write('No web scraping tools available. Enable MCP_EXPOSE_WEB=true.\n');
          return 0;
        }
        ctx.stdout.write('\nWeb Scraping Tools:\n');
        for (const tool of webTools) {
          ctx.stdout.write(`\n${tool.name}\n`);
          ctx.stdout.write(`  ${tool.description || '(no description)'}\n`);
        }
      } else if (subcommand === 'servers') {
        const result = await apiCall(baseUrl, '/api/v1/mcp/servers?limit=100', { token });
        if (!result.ok) {
          ctx.stderr.write(`Failed to fetch servers: ${apiErrorMessage(result)}\n`);
          return 1;
        }
        if (json) {
          ctx.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
          return 0;
        }
        const { servers, total } = result.data as { servers: McpServerConfig[]; total: number };
        if (servers.length === 0) {
          ctx.stdout.write('No MCP servers registered.\n');
          return 0;
        }
        ctx.stdout.write(`\nMCP servers: ${formatCount(servers.length, total)}\n`);
        ctx.stdout.write(
          formatTable(
            servers.map((s) => ({
              id: s.id,
              name: s.name,
              transport: s.transport,
              enabled: s.enabled ? 'yes' : 'no',
            }))
          ) + '\n'
        );
      } else {
        ctx.stderr.write(`Unknown subcommand: ${subcommand}\n`);
        ctx.stderr.write(`Run 'secureyeoman scraper --help' for usage.\n`);
        return 1;
      }
      return 0;
    } catch (err) {
      ctx.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  },
};
