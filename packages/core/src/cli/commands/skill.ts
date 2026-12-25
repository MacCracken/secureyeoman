/**
 * CLI — skill command (Community Skills / Marketplace)
 *
 * Subcommands: list, show, install, uninstall, sync
 */

import type { MarketplaceSkill } from '@secureyeoman/shared';
import type { CommunitySyncResult } from '../../marketplace/manager.js';
import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  extractFlag,
  apiCall,
  apiErrorMessage,
  colorContext,
  formatCount,
  LONG_TIMEOUT_MS,
  unwrap,
} from '../utils.js';

const USAGE = `
Usage: secureyeoman skill <subcommand> [options]

Subcommands:
  list [--query Q] [--category C]  Search/list marketplace skills (at most 100)
  show <id>                        Show skill details
  install <id>                     Install a skill
  uninstall <id>                   Uninstall a skill
  sync                             Sync community skills repository

Options:
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  --query <q>       Search query
  --category <c>    Filter by category
  -h, --help        Show this help
`;

export const skillCommand: Command = {
  name: 'skill',
  aliases: ['marketplace'],
  description: 'Community skills marketplace management',
  usage: 'secureyeoman skill <subcommand> [options]',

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
    const args = argv.slice(1);

    try {
      switch (sub) {
        case 'list':
          return await runList(ctx, baseUrl, token, jsonOutput, args);
        case 'show':
          return await runShow(ctx, baseUrl, token, jsonOutput, args);
        case 'install':
          return await runInstall(ctx, baseUrl, token, jsonOutput, args);
        case 'uninstall':
          return await runUninstall(ctx, baseUrl, token, jsonOutput, args);
        case 'sync':
          return await runSync(ctx, baseUrl, token, jsonOutput);
        default:
          ctx.stderr.write(`Unknown subcommand: ${sub ?? '(none)'}\n${USAGE}\n`);
          return 1;
      }
    } catch (err) {
      ctx.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  },
};

// ── list ────────────────────────────────────────────────────────────────────

async function runList(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const queryResult = extractFlag(args, 'query', 'q');
  const categoryResult = extractFlag(queryResult.rest, 'category', 'c');

  const params = new URLSearchParams({ limit: '100' });
  if (queryResult.value) params.set('query', queryResult.value);
  if (categoryResult.value) params.set('category', categoryResult.value);

  const res = await apiCall(baseUrl, `/api/v1/marketplace?${params.toString()}`, { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch skills: ${apiErrorMessage(res)}\n`);
    return 1;
  }

  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }

  const { skills, total } = res.data as { skills: MarketplaceSkill[]; total: number };
  if (skills.length === 0) {
    ctx.stdout.write('  No skills found.\n');
    return 0;
  }

  const c = colorContext(ctx.stdout);
  ctx.stdout.write(
    `\n  ${c.bold('Marketplace Skills')} (${formatCount(skills.length, total)})\n\n`
  );
  for (const s of skills) {
    const sourceColor =
      s.source === 'builtin' ? c.dim : s.source === 'community' ? c.cyan : c.green;
    ctx.stdout.write(
      `  ${c.cyan(s.id)}  ${s.name}  ${sourceColor(s.source)}  ${s.category ?? ''}\n`
    );
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── show ────────────────────────────────────────────────────────────────────

async function runShow(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const id = args[0];
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman skill show <id>\n');
    return 1;
  }

  const res = await apiCall(baseUrl, `/api/v1/marketplace/${encodeURIComponent(id)}`, { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch skill: ${apiErrorMessage(res)}\n`);
    return 1;
  }

  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }

  const skill = unwrap<MarketplaceSkill>(res.data, 'skill');
  const c = colorContext(ctx.stdout);
  const sourceColor =
    skill.source === 'builtin' ? c.dim : skill.source === 'community' ? c.cyan : c.green;

  ctx.stdout.write(`\n  ${c.bold('Skill Details')}\n\n`);
  ctx.stdout.write(`  ID:          ${c.cyan(skill.id)}\n`);
  ctx.stdout.write(`  Name:        ${skill.name}\n`);
  ctx.stdout.write(`  Source:      ${sourceColor(skill.source)}\n`);
  ctx.stdout.write(`  Category:    ${skill.category ?? ''}\n`);
  ctx.stdout.write(`  Version:     ${skill.version ?? ''}\n`);
  ctx.stdout.write(`  Description: ${skill.description ?? ''}\n`);
  ctx.stdout.write('\n');
  return 0;
}

// ── install ─────────────────────────────────────────────────────────────────

async function runInstall(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const id = args[0];
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman skill install <id>\n');
    return 1;
  }

  const res = await apiCall(baseUrl, `/api/v1/marketplace/${encodeURIComponent(id)}/install`, {
    method: 'POST',
    token,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to install skill: ${apiErrorMessage(res)}\n`);
    return 1;
  }

  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }

  ctx.stdout.write(`  Installed skill ${id}\n`);
  return 0;
}

// ── uninstall ───────────────────────────────────────────────────────────────

async function runUninstall(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const id = args[0];
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman skill uninstall <id>\n');
    return 1;
  }

  const res = await apiCall(baseUrl, `/api/v1/marketplace/${encodeURIComponent(id)}/uninstall`, {
    method: 'POST',
    token,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to uninstall skill: ${apiErrorMessage(res)}\n`);
    return 1;
  }

  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }

  ctx.stdout.write(`  Uninstalled skill ${id}\n`);
  return 0;
}

// ── sync ────────────────────────────────────────────────────────────────────

async function runSync(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/marketplace/community/sync', {
    method: 'POST',
    token,
    timeoutMs: LONG_TIMEOUT_MS,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to sync community repository: ${apiErrorMessage(res)}\n`);
    return 1;
  }

  // The server answers 200 for a sync that failed, with the reasons in `errors`.
  const data = res.data as CommunitySyncResult;
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(data, null, 2) + '\n');
  } else {
    ctx.stdout.write(
      `  Community skills: ${data.added} added, ${data.updated} updated, ${data.removed} removed, ${data.skipped} skipped\n`
    );
    for (const error of data.errors) ctx.stderr.write(`  ${error}\n`);
  }
  return data.errors.length > 0 ? 1 : 0;
}
