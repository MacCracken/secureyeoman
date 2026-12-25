/**
 * Health Command — Check the health of a running SecureYeoman instance.
 */

import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  formatUptime,
  apiCall,
  apiErrorMessage,
  colorContext,
} from '../utils.js';

export const healthCommand: Command = {
  name: 'health',
  description: 'Check health of a running instance',
  usage: 'secureyeoman health [--url URL] [--json]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value) {
      ctx.stdout.write(`
Usage: ${this.usage}

Options:
      --url <url>    Server URL (default: http://127.0.0.1:18789)
      --json         Output raw JSON
  -h, --help         Show this help
\n`);
      return 0;
    }
    argv = helpResult.rest;

    const { baseUrl, json: jsonOutput } = extractCommonFlags(argv);

    try {
      const result = await apiCall(baseUrl, '/health');

      const data = result.data as Record<string, unknown>;
      // A failed check is a 503 that says which one it was.
      if (typeof data?.status !== 'string') {
        ctx.stderr.write(`Health check failed: ${apiErrorMessage(result)}\n`);
        return 1;
      }

      if (jsonOutput) {
        ctx.stdout.write(JSON.stringify(data, null, 2) + '\n');
        return data.status === 'ok' ? 0 : 1;
      }

      const c = colorContext(ctx.stdout);
      const { status } = data;
      const version = data.version as string;
      const uptime = data.uptime as number;
      const checks = data.checks as Record<string, boolean>;

      const statusLabel = status === 'ok' ? c.green('OK') : c.red('ERROR');
      ctx.stdout.write(`\n  Status:   ${statusLabel}\n`);
      ctx.stdout.write(`  Version:  ${version}\n`);
      ctx.stdout.write(`  Uptime:   ${formatUptime(uptime)}\n`);
      ctx.stdout.write(`  Server:   ${baseUrl}\n`);

      if (checks) {
        ctx.stdout.write('\n  Checks:\n');
        for (const [name, ok] of Object.entries(checks)) {
          const label = ok ? c.green('pass') : c.red('FAIL');
          ctx.stdout.write(`    ${name.padEnd(16)} ${label}\n`);
        }
      }
      ctx.stdout.write('\n');

      return status === 'ok' ? 0 : 1;
    } catch (err) {
      ctx.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  },
};
