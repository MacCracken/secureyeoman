/**
 * License Command — View and set the SecureYeoman license key.
 *
 * Sub-commands:
 *   status          Show current license tier, features, and expiry
 *   set [key]       Upload a license key to the running instance
 */

import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  apiCall,
  apiErrorMessage,
  colorContext,
  readSecret,
} from '../utils.js';
import { errorToString } from '../../utils/errors.js';

const USAGE = `
Usage: secureyeoman license <subcommand> [options]

Subcommands:
  status            Show current license tier, features, and expiry
  set [key]         Upload a license key to the running instance. Other users of this
                    machine can read an argument in the process list: better leave the key
                    out and enter it when asked, or pipe it in

Options:
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  -h, --help        Show this help

Environment:
  SECUREYEOMAN_LICENSE_KEY   License key read by the server at startup.
                             Use 'set' to update at runtime without restart.
`;

export const licenseCommand: Command = {
  name: 'license',
  aliases: ['lic'],
  description: 'View and manage the SecureYeoman license',
  usage: 'secureyeoman license <status|set> [options]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value) {
      ctx.stdout.write(USAGE + '\n');
      return 0;
    }
    argv = helpResult.rest;

    const { baseUrl, token, json: jsonOutput, rest } = extractCommonFlags(argv);
    argv = rest;

    const sub = argv[0];

    if (!sub || sub === 'status') {
      return runStatus(ctx, baseUrl, token, jsonOutput);
    }

    if (sub === 'set') {
      const key = argv[1] || (await readSecret('License key', ctx.stderr));
      if (!key) {
        ctx.stderr.write('Usage: secureyeoman license set [key]\nNo key was given.\n');
        return 1;
      }
      return runSet(ctx, baseUrl, token, key, jsonOutput);
    }

    ctx.stderr.write(`Unknown subcommand: ${sub}\n${USAGE}\n`);
    return 1;
  },
};

async function runStatus(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  try {
    const res = await apiCall(baseUrl, '/api/v1/license/status', { token });
    if (!res.ok) {
      ctx.stderr.write(`Failed to fetch license status: ${apiErrorMessage(res)}\n`);
      return 1;
    }

    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
      return 0;
    }

    const d = res.data as Record<string, unknown>;
    const c = colorContext(ctx.stdout);

    const tier = String(d.tier);
    const tierName = tier.charAt(0).toUpperCase() + tier.slice(1);
    const tierLabel = tier === 'community' ? c.yellow(tierName) : c.green(tierName);
    const validLabel = d.valid ? c.green('Yes') : c.yellow('No');
    const features = (d.features as string[]) ?? [];
    const featureList = features.length ? features.join(', ') : '—';

    ctx.stdout.write(`
  SecureYeoman License

    Tier          : ${tierLabel}
    Valid Key     : ${validLabel}
    Organization  : ${(d.organization as string) ?? '—'}
    Seats         : ${(d.seats as number) ?? '—'}
    License ID    : ${(d.licenseId as string) ?? '—'}
    Features      : ${featureList}
    Expires       : ${(d.expiresAt as string) ?? 'never'}
${d.error ? `\n    ⚠  Error: ${d.error as string}\n` : ''}
`);
    return 0;
  } catch (err) {
    ctx.stderr.write(`${errorToString(err)}\n`);
    return 1;
  }
}

async function runSet(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  key: string,
  jsonOutput: boolean
): Promise<number> {
  try {
    const res = await apiCall(baseUrl, '/api/v1/license/key', {
      method: 'POST',
      body: { key },
      token,
    });

    if (!res.ok) {
      ctx.stderr.write(`Failed to set license key: ${apiErrorMessage(res)}\n`);
      return 1;
    }

    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
      return 0;
    }

    const d = res.data as Record<string, unknown>;
    const c = colorContext(ctx.stdout);
    ctx.stdout.write(
      `${c.green('✓')} License key accepted — tier: ${c.green(String(d.tier))}, org: ${String(d.organization ?? '—')}\n`
    );
    return 0;
  } catch (err) {
    ctx.stderr.write(`${errorToString(err)}\n`);
    return 1;
  }
}
