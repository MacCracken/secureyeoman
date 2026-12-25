/**
 * Provider Command — Manage multi-account AI provider keys and costs.
 *
 * Sub-commands:
 *   list                List all provider accounts
 *   add <provider>      Add a new provider account
 *   validate <id>       Validate a provider account key
 *   set-default <id>    Set an account as the provider default
 *   costs               Show cost summary
 *   rotate <id>         Rotate an account's API key
 */

import type { AccountCostSummary, ProviderAccount } from '@secureyeoman/shared';
import type { Command, CommandContext } from '../router.js';
import {
  extractFlag,
  extractBoolFlag,
  extractCommonFlags,
  apiCall,
  apiErrorMessage,
  colorContext,
  handleLicenseError,
  readSecret,
} from '../utils.js';
import { errorToString } from '../../utils/errors.js';

const USAGE = `
Usage: secureyeoman provider <subcommand> [options]

Subcommands:
  list                     List all provider accounts
  add <provider>           Add a new provider account (prompts for key securely)
  validate <id>            Validate a provider account's API key
  set-default <id>         Set an account as the default for its provider
  costs                    Show per-account cost summary
  rotate <id>              Rotate an account's API key

Options:
  --url <url>              Server URL (default: http://127.0.0.1:18789)
  --token <token>          Auth token (default: SECUREYEOMAN_TOKEN)
  --json                   Output raw JSON
  --provider <name>        Filter by provider (for list/costs)
  --label <label>          Account label (required for add)
  --key <key>              API key (for add/rotate). Other users of this machine can read it
                           in the process list: better enter it when asked, or pipe it in
  --default                Set as default (for add)
  --days <n>               Only the costs of the last n days (for costs, default: all)
  -h, --help               Show this help
`;

export const providerCommand: Command = {
  name: 'provider',
  aliases: ['prov'],
  description: 'Manage multi-account AI provider keys and costs',
  usage: 'secureyeoman provider <list|add|validate|set-default|costs|rotate> [options]',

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

    switch (sub) {
      case 'list':
        return runList(ctx, baseUrl, token, jsonOutput, argv.slice(1));
      case 'add':
        return runAdd(ctx, baseUrl, token, jsonOutput, argv.slice(1));
      case 'validate':
        return runValidate(ctx, baseUrl, token, jsonOutput, argv[1]);
      case 'set-default':
        return runSetDefault(ctx, baseUrl, token, jsonOutput, argv[1]);
      case 'costs':
        return runCosts(ctx, baseUrl, token, jsonOutput, argv.slice(1));
      case 'rotate':
        return runRotate(ctx, baseUrl, token, jsonOutput, argv.slice(1));
      default:
        if (!sub) {
          ctx.stderr.write('Missing subcommand.\n' + USAGE + '\n');
        } else {
          ctx.stderr.write(`Unknown subcommand: ${sub}\n${USAGE}\n`);
        }
        return 1;
    }
  },
};

/** The state of an account's key, with the reason why it is refused. */
function keyStatus(ctx: CommandContext, account: ProviderAccount): string {
  const c = colorContext(ctx.stdout);
  if (account.status === 'active') return c.green(account.status);
  const reason = account.accountInfo?.error;
  return c.red(account.status) + (typeof reason === 'string' ? ` (${reason})` : '');
}

async function runList(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  argv: string[]
): Promise<number> {
  const { value: provider } = extractFlag(argv, 'provider');
  const qs = provider ? `?provider=${encodeURIComponent(provider)}` : '';

  try {
    const res = await apiCall(baseUrl, `/api/v1/provider-accounts${qs}`, { token });
    if (!res.ok) {
      ctx.stderr.write(`Failed to list provider accounts: ${apiErrorMessage(res)}\n`);
      return 1;
    }

    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
      return 0;
    }

    const accounts = res.data as ProviderAccount[];
    if (accounts.length === 0) {
      ctx.stdout.write('No provider accounts configured.\n');
      return 0;
    }

    const c = colorContext(ctx.stdout);
    ctx.stdout.write('\n  Provider Accounts\n\n');
    for (const a of accounts) {
      const statusColor = a.status === 'active' ? c.green : c.red;
      const defaultTag = a.isDefault ? c.yellow(' [DEFAULT]') : '';
      ctx.stdout.write(
        `    ${c.bold(a.label)}${defaultTag}\n` +
          `      ID       : ${a.id}\n` +
          `      Provider : ${a.provider}\n` +
          `      Status   : ${statusColor(a.status)}\n\n`
      );
    }
    return 0;
  } catch (err) {
    ctx.stderr.write(`${errorToString(err)}\n`);
    return 1;
  }
}

async function runAdd(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  argv: string[]
): Promise<number> {
  const provider = argv[0];
  if (!provider) {
    ctx.stderr.write('Usage: secureyeoman provider add <provider> --label <name> [--key <key>]\n');
    return 1;
  }

  let restArgs = argv.slice(1);
  const labelResult = extractFlag(restArgs, 'label');
  restArgs = labelResult.rest;
  const keyResult = extractFlag(restArgs, 'key');
  restArgs = keyResult.rest;
  const defaultResult = extractBoolFlag(restArgs, 'default');

  const label = labelResult.value;
  let apiKey = keyResult.value;

  if (!label) {
    ctx.stderr.write('--label is required\n');
    return 1;
  }

  apiKey ||= await readSecret(`  API key for ${provider}`, ctx.stderr);
  if (!apiKey) {
    ctx.stderr.write('API key is required (enter it when asked, pipe it in or use --key)\n');
    return 1;
  }

  try {
    const res = await apiCall(baseUrl, '/api/v1/provider-accounts', {
      method: 'POST',
      body: { provider, label, apiKey, isDefault: defaultResult.value },
      token,
    });

    if (handleLicenseError(res, ctx.stderr)) return 1;
    if (!res.ok) {
      ctx.stderr.write(`Failed to add account: ${apiErrorMessage(res)}\n`);
      return 1;
    }

    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
      return 0;
    }

    const d = res.data as ProviderAccount;
    ctx.stdout.write(`Account created: ${d.id} (${d.label})\n`);
    return 0;
  } catch (err) {
    ctx.stderr.write(`${errorToString(err)}\n`);
    return 1;
  }
}

async function runValidate(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  id?: string
): Promise<number> {
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman provider validate <account-id>\n');
    return 1;
  }

  try {
    const res = await apiCall(
      baseUrl,
      `/api/v1/provider-accounts/${encodeURIComponent(id)}/validate`,
      {
        method: 'POST',
        token,
      }
    );

    if (!res.ok) {
      ctx.stderr.write(`Validation failed: ${apiErrorMessage(res)}\n`);
      return 1;
    }

    const d = res.data as ProviderAccount;
    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(d, null, 2) + '\n');
    } else {
      ctx.stdout.write(`Account ${d.id}: ${keyStatus(ctx, d)}\n`);
    }
    return d.status === 'active' ? 0 : 1;
  } catch (err) {
    ctx.stderr.write(`${errorToString(err)}\n`);
    return 1;
  }
}

async function runSetDefault(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  id?: string
): Promise<number> {
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman provider set-default <account-id>\n');
    return 1;
  }

  try {
    const res = await apiCall(
      baseUrl,
      `/api/v1/provider-accounts/${encodeURIComponent(id)}/set-default`,
      { method: 'POST', token }
    );

    if (!res.ok) {
      ctx.stderr.write(`Failed to set default: ${apiErrorMessage(res)}\n`);
      return 1;
    }

    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
      return 0;
    }

    const d = res.data as ProviderAccount;
    ctx.stdout.write(`Default set: ${d.label} (${d.provider})\n`);
    return 0;
  } catch (err) {
    ctx.stderr.write(`${errorToString(err)}\n`);
    return 1;
  }
}

async function runCosts(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  argv: string[]
): Promise<number> {
  const { value: provider } = extractFlag(argv, 'provider');
  const { value: days } = extractFlag(argv, 'days');
  if (days !== undefined && !(Number(days) > 0)) {
    ctx.stderr.write('--days must be a number of days\n');
    return 1;
  }
  const from = days ? `?from=${Math.round(Date.now() - Number(days) * 86_400_000)}` : '';

  try {
    const res = await apiCall(baseUrl, `/api/v1/provider-accounts/costs${from}`, { token });
    if (!res.ok) {
      ctx.stderr.write(`Failed to fetch costs: ${apiErrorMessage(res)}\n`);
      return 1;
    }

    // The servers filter by account only.
    const summaries = (res.data as AccountCostSummary[]).filter(
      (s) => !provider || s.provider === provider
    );
    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(summaries, null, 2) + '\n');
      return 0;
    }

    if (summaries.length === 0) {
      ctx.stdout.write('No cost data available.\n');
      return 0;
    }

    const c = colorContext(ctx.stdout);
    ctx.stdout.write('\n  Provider Account Costs\n\n');
    ctx.stdout.write(
      '    ' +
        'Provider'.padEnd(14) +
        'Label'.padEnd(30) +
        'Cost (USD)'.padEnd(14) +
        'Requests'.padEnd(12) +
        '\n'
    );
    ctx.stdout.write('    ' + '─'.repeat(70) + '\n');

    for (const s of summaries) {
      const cost = s.totalCostUsd.toFixed(4);
      ctx.stdout.write(
        '    ' +
          s.provider.padEnd(14) +
          s.label.padEnd(30) +
          c.green(`$${cost}`).padEnd(14 + c.green('').length) +
          String(s.totalRequests).padEnd(12) +
          '\n'
      );
    }
    ctx.stdout.write('\n');
    return 0;
  } catch (err) {
    ctx.stderr.write(`${errorToString(err)}\n`);
    return 1;
  }
}

async function runRotate(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  argv: string[]
): Promise<number> {
  const id = argv[0];
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman provider rotate <account-id> [--key <new-key>]\n');
    return 1;
  }

  const newKey =
    extractFlag(argv.slice(1), 'key').value || (await readSecret('  New API key', ctx.stderr));
  if (!newKey) {
    ctx.stderr.write('New API key is required (enter it when asked, pipe it in or use --key)\n');
    return 1;
  }

  try {
    const res = await apiCall(
      baseUrl,
      `/api/v1/provider-accounts/${encodeURIComponent(id)}/rotate`,
      { method: 'POST', body: { newKey }, token }
    );

    if (!res.ok) {
      ctx.stderr.write(`Key rotation failed: ${apiErrorMessage(res)}\n`);
      return 1;
    }

    // The server has stored the key, and tried it out.
    const d = res.data as ProviderAccount;
    ctx.stdout.write(
      jsonOutput
        ? JSON.stringify(d, null, 2) + '\n'
        : `Key rotated: ${d.label} → ${keyStatus(ctx, d)}\n`
    );
    return d.status === 'active' ? 0 : 1;
  } catch (err) {
    ctx.stderr.write(`${errorToString(err)}\n`);
    return 1;
  }
}
