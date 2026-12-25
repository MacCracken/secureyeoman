/**
 * Browser Command — Manage browser automation sessions.
 */

import type { BrowserSession } from '../../browser/storage.js';
import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  extractFlag,
  formatCount,
  formatTable,
  formatTime,
  apiCall,
  apiErrorMessage,
} from '../utils.js';

export const browserCommand: Command = {
  name: 'browser',
  aliases: ['br'],
  description: 'Manage browser automation sessions',
  usage: 'secureyeoman browser <list|stats|config|session ID>',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value) {
      ctx.stdout.write(`
Usage: ${this.usage}

Commands:
  list              List browser sessions, newest first
  stats             Show browser session statistics
  config            Show browser configuration
  session <id>      Get details of a specific session

Options:
  --limit <n>       Number of sessions to list (default: 20, at most 100)
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  -h, --help        Show this help
`);
      return 0;
    }
    argv = helpResult.rest;

    const { baseUrl, token, json, rest: argvAfterFlags } = extractCommonFlags(argv);
    const limitResult = extractFlag(argvAfterFlags, 'limit');
    argv = limitResult.rest;
    const subcommand = argv[0];

    try {
      if (!subcommand || subcommand === 'list') {
        const query = limitResult.value ? `?limit=${encodeURIComponent(limitResult.value)}` : '';
        const result = await apiCall(baseUrl, `/api/v1/browser/sessions${query}`, { token });
        if (!result.ok) {
          ctx.stderr.write(`Failed to fetch sessions: ${apiErrorMessage(result)}\n`);
          return 1;
        }
        if (json) {
          ctx.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
          return 0;
        }
        const { sessions, total } = result.data as { sessions: BrowserSession[]; total: number };
        if (sessions.length === 0) {
          ctx.stdout.write('No browser sessions.\n');
          return 0;
        }
        ctx.stdout.write(`\nBrowser sessions: ${formatCount(sessions.length, total)}\n`);
        ctx.stdout.write(
          formatTable(
            sessions.map((s) => ({
              id: s.id,
              status: s.status,
              tool: s.toolName,
              created: formatTime(s.createdAt),
              url: s.url ?? '',
            }))
          ) + '\n'
        );
      } else if (subcommand === 'stats') {
        const result = await apiCall(baseUrl, '/api/v1/browser/sessions/stats', { token });
        if (!result.ok) {
          ctx.stderr.write(`Failed to fetch stats: ${apiErrorMessage(result)}\n`);
          return 1;
        }
        const stats = result.data as Record<string, unknown>;
        if (json) {
          ctx.stdout.write(JSON.stringify(stats, null, 2) + '\n');
          return 0;
        }
        ctx.stdout.write('\nBrowser Stats:\n');
        for (const [key, value] of Object.entries(stats)) {
          ctx.stdout.write(`  ${key}: ${JSON.stringify(value)}\n`);
        }
        ctx.stdout.write('\n');
      } else if (subcommand === 'config') {
        const result = await apiCall(baseUrl, '/api/v1/browser/config', { token });
        if (!result.ok) {
          ctx.stderr.write(`Failed to fetch config: ${apiErrorMessage(result)}\n`);
          return 1;
        }
        if (!json) ctx.stdout.write('\nBrowser Configuration:\n');
        ctx.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
      } else if (subcommand === 'session') {
        const sessionId = argv[1];
        if (!sessionId) {
          ctx.stderr.write('Usage: secureyeoman browser session <id>\n');
          return 1;
        }
        const result = await apiCall(
          baseUrl,
          `/api/v1/browser/sessions/${encodeURIComponent(sessionId)}`,
          { token }
        );
        if (!result.ok) {
          ctx.stderr.write(`Failed to fetch session: ${apiErrorMessage(result)}\n`);
          return 1;
        }
        if (!json) ctx.stdout.write('\nSession Details:\n');
        ctx.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
      } else {
        ctx.stderr.write(`Unknown subcommand: ${subcommand}\n`);
        ctx.stderr.write(`Run 'secureyeoman browser --help' for usage.\n`);
        return 1;
      }
      return 0;
    } catch (err) {
      ctx.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  },
};
