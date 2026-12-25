/**
 * CLI — alert command
 *
 * Subcommands: rules, show, test, delete
 */

import type { AlertRule } from '../../telemetry/alert-storage.js';
import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  apiCall,
  apiErrorMessage,
  colorContext,
  formatCount,
  formatTime,
} from '../utils.js';

const USAGE = `
Usage: secureyeoman alert <subcommand> [options]

Subcommands:
  rules                    List alert rules
  show <id>                Show alert rule details
  test <id>                Check a rule against the current metrics; when it fires, its
                           channels are alerted
  delete <id>              Delete an alert rule

Options:
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  -h, --help        Show this help
`;

export const alertCommand: Command = {
  name: 'alert',
  description: 'Alert rule management and testing',
  usage: 'secureyeoman alert <subcommand> [options]',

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
        case 'rules':
          return await runRules(ctx, baseUrl, token, jsonOutput);
        case 'show':
          return await runShow(ctx, baseUrl, token, jsonOutput, args);
        case 'test':
          return await runTest(ctx, baseUrl, token, jsonOutput, args);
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

// ── rules ───────────────────────────────────────────────────────────────────

async function runRules(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/alerts/rules?limit=1000', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch alert rules: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { rules, total } = res.data as { rules: AlertRule[]; total: number };
  if (rules.length === 0) {
    ctx.stdout.write('  No alert rules configured.\n');
    return 0;
  }
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Alert Rules')} (${formatCount(rules.length, total)})\n\n`);
  for (const rule of rules) {
    const status = rule.enabled ? c.green('enabled') : c.red('disabled');
    ctx.stdout.write(`  ${c.cyan(rule.id)}  ${rule.name}  ${status}\n`);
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
    ctx.stderr.write('Usage: secureyeoman alert show <id>\n');
    return 1;
  }
  const res = await apiCall(baseUrl, `/api/v1/alerts/rules/${encodeURIComponent(id)}`, { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch alert rule: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { rule } = res.data as { rule: AlertRule };
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Alert Rule')}\n\n`);
  ctx.stdout.write(`  ID:          ${rule.id}\n`);
  ctx.stdout.write(`  Name:        ${rule.name}\n`);
  if (rule.description) ctx.stdout.write(`  Description: ${rule.description}\n`);
  ctx.stdout.write(`  Enabled:     ${rule.enabled ? c.green('yes') : c.red('no')}\n`);
  ctx.stdout.write(`  Condition:   ${rule.metricPath} ${rule.operator} ${rule.threshold}\n`);
  // Only the types: the URLs and routing keys are secrets.
  ctx.stdout.write(`  Channels:    ${rule.channels.map((ch) => ch.type).join(', ') || 'none'}\n`);
  ctx.stdout.write(`  Cooldown:    ${rule.cooldownSeconds}s\n`);
  ctx.stdout.write(`  Last fired:  ${formatTime(rule.lastFiredAt)}\n`);
  ctx.stdout.write('\n');
  return 0;
}

// ── test ────────────────────────────────────────────────────────────────────

async function runTest(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const id = args[0];
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman alert test <id>\n');
    return 1;
  }
  // The server tests a rule against the metrics in the request, not its own.
  const metrics = await apiCall(baseUrl, '/api/v1/metrics', { token });
  if (!metrics.ok) {
    ctx.stderr.write(`Failed to fetch the metrics: ${apiErrorMessage(metrics)}\n`);
    return 1;
  }
  const res = await apiCall(baseUrl, `/api/v1/alerts/rules/${encodeURIComponent(id)}/test`, {
    method: 'POST',
    token,
    body: metrics.data,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to test alert rule: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { fired, value } = res.data as { fired: boolean; value: number | null };
  const c = colorContext(ctx.stdout);
  const firedLabel = fired ? c.green('fired') : c.yellow('not fired');
  ctx.stdout.write(`\n  ${c.bold('Test Result')}\n\n`);
  ctx.stdout.write(`  Rule:    ${id}\n`);
  ctx.stdout.write(`  Status:  ${firedLabel}\n`);
  ctx.stdout.write(`  Value:   ${value ?? 'none: the metrics have no number for this rule'}\n`);
  ctx.stdout.write('\n');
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
    ctx.stderr.write('Usage: secureyeoman alert delete <id>\n');
    return 1;
  }
  const res = await apiCall(baseUrl, `/api/v1/alerts/rules/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    token,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to delete alert rule: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  ctx.stdout.write(
    jsonOutput ? JSON.stringify({ deleted: true }, null, 2) + '\n' : `  Deleted alert rule ${id}\n`
  );
  return 0;
}
