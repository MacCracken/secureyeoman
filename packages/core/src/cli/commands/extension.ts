/**
 * Extension Command — Manage lifecycle extension hooks.
 */

import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  formatTable,
  apiCall,
  apiErrorMessage,
} from '../utils.js';

export const extensionCommand: Command = {
  name: 'extension',
  description: 'Manage lifecycle extension hooks',
  usage: 'secureyeoman extension <subcommand> [options]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value || argv.length === 0) {
      ctx.stdout.write(`
Usage: ${this.usage}

Subcommands:
  list              List registered extensions
  hooks             List hook registrations
  webhooks          List webhooks
  discover          Trigger extension discovery scan
  remove <id>       Remove an extension

Options:
      --url <url>     Server URL (default: http://127.0.0.1:18789)
      --token <token> Auth token (default: SECUREYEOMAN_TOKEN)
      --json          Output raw JSON
  -h, --help          Show this help
\n`);
      return 0;
    }
    argv = helpResult.rest;

    const { baseUrl, token, json: jsonOutput, rest } = extractCommonFlags(argv);
    const [subcommand, id] = rest;

    try {
      switch (subcommand) {
        case 'list': {
          const res = await apiCall(baseUrl, '/api/v1/extensions', { token });
          if (!res.ok) {
            ctx.stderr.write(`Failed to fetch extensions: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          const data = res.data as {
            extensions: { id: string; name: string; version: string }[];
          };
          if (jsonOutput) {
            ctx.stdout.write(JSON.stringify(data, null, 2) + '\n');
          } else {
            const rows = (data.extensions ?? []).map((e) => ({
              id: e.id,
              name: e.name,
              version: e.version,
            }));
            ctx.stdout.write(formatTable(rows) + '\n');
          }
          return 0;
        }

        case 'hooks': {
          const res = await apiCall(baseUrl, '/api/v1/extensions/hooks', { token });
          if (!res.ok) {
            ctx.stderr.write(`Failed to fetch hooks: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          const data = res.data as {
            hooks: {
              id: string;
              hookPoint: string;
              extensionId: string;
              semantics: string;
              priority: number;
            }[];
          };
          if (jsonOutput) {
            ctx.stdout.write(JSON.stringify(data, null, 2) + '\n');
          } else {
            const rows = (data.hooks ?? []).map((h) => ({
              id: h.id,
              hookPoint: h.hookPoint,
              extension: h.extensionId,
              semantics: h.semantics,
              priority: String(h.priority),
            }));
            ctx.stdout.write(formatTable(rows) + '\n');
          }
          return 0;
        }

        case 'webhooks': {
          const res = await apiCall(baseUrl, '/api/v1/extensions/webhooks', { token });
          if (!res.ok) {
            ctx.stderr.write(`Failed to fetch webhooks: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          const data = res.data as {
            webhooks: { id: string; url: string; hookPoints: string[]; enabled: boolean }[];
          };
          if (jsonOutput) {
            ctx.stdout.write(JSON.stringify(data, null, 2) + '\n');
          } else {
            const rows = (data.webhooks ?? []).map((w) => ({
              id: w.id,
              url: w.url,
              points: (w.hookPoints ?? []).length.toString(),
              enabled: w.enabled ? 'yes' : 'no',
            }));
            ctx.stdout.write(formatTable(rows) + '\n');
          }
          return 0;
        }

        case 'discover': {
          const res = await apiCall(baseUrl, '/api/v1/extensions/discover', {
            method: 'POST',
            token,
          });
          if (!res.ok) {
            ctx.stderr.write(`Discovery failed: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          const data = res.data as {
            manifests: { id: string; name: string; version: string }[];
            count: number;
          };
          if (jsonOutput) {
            ctx.stdout.write(JSON.stringify(data, null, 2) + '\n');
            return 0;
          }
          ctx.stdout.write(`Discovered ${data.count} extension(s)\n`);
          for (const { id, name, version } of data.manifests) {
            ctx.stdout.write(`  ${name} ${version} (${id})\n`);
          }
          return 0;
        }

        case 'remove': {
          if (!id) {
            ctx.stderr.write('Usage: secureyeoman extension remove <id>\n');
            return 1;
          }
          const res = await apiCall(baseUrl, `/api/v1/extensions/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            token,
          });
          if (!res.ok) {
            ctx.stderr.write(`Failed to remove extension: ${apiErrorMessage(res)}\n`);
            return 1;
          }
          ctx.stdout.write(jsonOutput ? '{ "deleted": true }\n' : `Extension ${id} removed\n`);
          return 0;
        }

        default:
          ctx.stderr.write(`Unknown subcommand: ${subcommand ?? '(none)'}\n`);
          return 1;
      }
    } catch (err) {
      ctx.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  },
};
