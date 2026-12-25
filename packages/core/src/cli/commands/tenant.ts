/**
 * CLI — tenant command
 *
 * Subcommands: list, show, create, delete
 */

import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  extractFlag,
  apiCall,
  apiErrorMessage,
  colorContext,
  formatCount,
  formatTime,
} from '../utils.js';

const USAGE = `
Usage: secureyeoman tenant <subcommand> [options]

Subcommands:
  list                     List tenants
  show <id>                Show tenant details
  create <name>            Create a tenant (--slug, --plan)
  delete <id>              Delete a tenant

Options:
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  --slug <slug>     Unique short name of lowercase letters, digits and hyphens
                    (default: made from the name)
  --plan <plan>     Tenant plan (default: free)
  -h, --help        Show this help
`;

export const tenantCommand: Command = {
  name: 'tenant',
  description: 'Tenant management',
  usage: 'secureyeoman tenant <subcommand> [options]',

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
          return await runList(ctx, baseUrl, token, jsonOutput);
        case 'show':
          return await runShow(ctx, baseUrl, token, jsonOutput, args);
        case 'create':
          return await runCreate(ctx, baseUrl, token, jsonOutput, args);
        case 'delete':
          return await runDelete(ctx, baseUrl, token, jsonOutput, args);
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

// ── helpers ─────────────────────────────────────────────────────────────────

function planColor(c: ReturnType<typeof colorContext>, plan: string): string {
  if (plan === 'enterprise') return c.cyan(plan);
  if (plan === 'pro') return c.green(plan);
  return c.dim(plan);
}

/** The name as a slug: lowercase letters, digits and single hyphens, 63 characters at most. */
function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 63)
    .replace(/^-|-$/g, '');
}

// ── list ────────────────────────────────────────────────────────────────────

async function runList(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/admin/tenants?limit=200', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch tenants: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  // The gateway answers { tenants, total }, sy-core a bare array.
  const tenants = (res.data as any)?.tenants ?? res.data;
  if (tenants.length === 0) {
    ctx.stdout.write('  No tenants found.\n');
    return 0;
  }
  const c = colorContext(ctx.stdout);
  const count = formatCount(tenants.length, (res.data as any)?.total);
  ctx.stdout.write(`\n  ${c.bold('Tenants')} (${count})\n\n`);
  for (const t of tenants) {
    ctx.stdout.write(
      `  ${c.cyan(t.id)}  ${t.name}  ${t.slug ?? ''}  ${planColor(c, t.plan ?? '')}\n`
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
    ctx.stderr.write('Usage: secureyeoman tenant show <id>\n');
    return 1;
  }

  const res = await apiCall(baseUrl, `/api/v1/admin/tenants/${encodeURIComponent(id)}`, { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch tenant ${id}: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const t = (res.data as any).tenant ?? res.data;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Tenant Details')}\n\n`);
  ctx.stdout.write(`  ID:      ${t.id}\n`);
  ctx.stdout.write(`  Name:    ${t.name}\n`);
  ctx.stdout.write(`  Slug:    ${t.slug ?? ''}\n`);
  ctx.stdout.write(`  Plan:    ${planColor(c, t.plan ?? '')}\n`);
  ctx.stdout.write(`  Created: ${formatTime(t.createdAt)}\n`);
  ctx.stdout.write('\n');
  return 0;
}

// ── create ──────────────────────────────────────────────────────────────────

async function runCreate(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const planResult = extractFlag(args, 'plan', 'p');
  const slugResult = extractFlag(planResult.rest, 'slug');
  const name = slugResult.rest[0];
  if (!name) {
    ctx.stderr.write('Usage: secureyeoman tenant create <name> [--slug <slug>] [--plan <plan>]\n');
    return 1;
  }
  const slug = slugResult.value ?? slugify(name);
  if (!slug) {
    ctx.stderr.write(`Cannot make a slug from "${name}": pass --slug <slug>\n`);
    return 1;
  }

  const res = await apiCall(baseUrl, '/api/v1/admin/tenants', {
    method: 'POST',
    token,
    body: { name, slug, plan: planResult.value },
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to create tenant: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const t = (res.data as any).tenant ?? res.data;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(
    `  Created tenant ${c.cyan(t.id)} (${t.name}, ${t.slug ?? ''}, ${planColor(c, t.plan ?? '')})\n`
  );
  return 0;
}

// ── delete ──────────────────────────────────────────────────────────────────

async function runDelete(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const id = args[0];
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman tenant delete <id>\n');
    return 1;
  }

  const res = await apiCall(baseUrl, `/api/v1/admin/tenants/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    token,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to delete tenant: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  ctx.stdout.write(
    jsonOutput ? JSON.stringify({ deleted: true }, null, 2) + '\n' : `  Deleted tenant ${id}\n`
  );
  return 0;
}
