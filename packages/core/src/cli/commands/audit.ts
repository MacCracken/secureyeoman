/**
 * CLI — audit command
 *
 * Subcommands: reports, show, run, schedule, health, approve
 */

import type {
  AuditSnapshot,
  MemoryAuditReport,
  MemoryAuditScope,
  MemoryHealthMetrics,
} from '@secureyeoman/shared';
import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  extractFlag,
  apiCall,
  apiErrorMessage,
  colorContext,
  formatTime,
  LONG_TIMEOUT_MS,
} from '../utils.js';

const USAGE = `
Usage: secureyeoman audit <subcommand> [options]

Subcommands:
  reports                  List the latest audit reports (200 at most)
  show <id>                Show specific audit report
  run [--scope daily|weekly|monthly]  Run an audit now and wait for it
  schedule                 Show current audit schedule
  health                   Show memory health metrics
  approve <id>             Approve a pending audit report

Options:
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  --scope <scope>   Audit scope: daily (default), weekly, monthly
  -h, --help        Show this help
`;

export const auditCommand: Command = {
  name: 'audit',
  aliases: [],
  description: 'Brain audit reports, scheduling, and health metrics',
  usage: 'secureyeoman audit <subcommand> [options]',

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
        case 'reports':
          return await runReports(ctx, baseUrl, token, jsonOutput);
        case 'show':
          return await runShow(ctx, baseUrl, token, jsonOutput, args);
        case 'run':
          return await runAudit(ctx, baseUrl, token, jsonOutput, args);
        case 'schedule':
          return await runSchedule(ctx, baseUrl, token, jsonOutput);
        case 'health':
          return await runHealth(ctx, baseUrl, token, jsonOutput);
        case 'approve':
          return await runApprove(ctx, baseUrl, token, jsonOutput, args);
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

function colorStatus(c: ReturnType<typeof colorContext>, status: string): string {
  if (status === 'completed') return c.green(status);
  return status === 'failed' ? c.red(status) : c.yellow(status);
}

// ── reports ─────────────────────────────────────────────────────────────────

async function runReports(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/brain/audit/reports?limit=200', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch audit reports: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { reports } = res.data as { reports: MemoryAuditReport[] };
  const c = colorContext(ctx.stdout);
  if (reports.length === 0) {
    ctx.stdout.write('  No audit reports found.\n');
    return 0;
  }
  ctx.stdout.write(`\n  ${c.bold('Audit Reports')} (${reports.length})\n\n`);
  for (const r of reports) {
    ctx.stdout.write(
      `  ${c.cyan(r.id)}  ${colorStatus(c, r.status)}  ${r.scope}  ${formatTime(r.startedAt)}\n`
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
    ctx.stderr.write('Usage: secureyeoman audit show <id>\n');
    return 1;
  }
  const res = await apiCall(baseUrl, `/api/v1/brain/audit/reports/${encodeURIComponent(id)}`, {
    token,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch report: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { report } = res.data as { report: MemoryAuditReport };
  const { compressionSummary, reorganizationSummary, maintenanceSummary } = report;
  const counts = (s: AuditSnapshot | null) =>
    s ? `${s.totalMemories} memories, ${s.totalKnowledge} knowledge entries` : 'n/a';
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Audit Report')}\n\n`);
  ctx.stdout.write(`  ID:          ${report.id}\n`);
  ctx.stdout.write(`  Status:      ${colorStatus(c, report.status)}\n`);
  if (report.error) ctx.stdout.write(`  Error:       ${report.error}\n`);
  ctx.stdout.write(`  Scope:       ${report.scope}\n`);
  ctx.stdout.write(`  Started:     ${formatTime(report.startedAt)}\n`);
  ctx.stdout.write(`  Completed:   ${formatTime(report.completedAt)}\n`);
  ctx.stdout.write(`  Before:      ${counts(report.preSnapshot)}\n`);
  ctx.stdout.write(`  After:       ${counts(report.postSnapshot)}\n`);
  if (compressionSummary) {
    const { memoriesCompressed, candidatesFound } = compressionSummary;
    ctx.stdout.write(`  Compressed:  ${memoriesCompressed} of ${candidatesFound} candidates\n`);
  }
  if (reorganizationSummary) {
    const { promoted, demoted, topicsMerged } = reorganizationSummary;
    ctx.stdout.write(
      `  Reorganized: ${promoted} promoted, ${demoted} demoted, ${topicsMerged} topics merged\n`
    );
  }
  if (maintenanceSummary) {
    const { expiredPruned, duplicatesRemoved } = maintenanceSummary;
    ctx.stdout.write(
      `  Maintenance: ${expiredPruned} expired and ${duplicatesRemoved} duplicates removed\n`
    );
  }
  for (const error of [
    ...(compressionSummary?.errors ?? []),
    ...(reorganizationSummary?.errors ?? []),
  ]) {
    ctx.stdout.write(`  ${c.red(error)}\n`);
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── run ─────────────────────────────────────────────────────────────────────

async function runAudit(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const scopeResult = extractFlag(args, 'scope');
  const scope = scopeResult.value ?? 'daily';

  const res = await apiCall(baseUrl, '/api/v1/brain/audit/run', {
    method: 'POST',
    token,
    body: { scope },
    // The server answers when the audit, which may ask a model, is done.
    timeoutMs: LONG_TIMEOUT_MS,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to run audit: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  const { report } = res.data as { report: MemoryAuditReport };
  const code = report.status === 'failed' ? 1 : 0;
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return code;
  }
  if (code) {
    ctx.stderr.write(`Audit ${report.id} failed: ${report.error ?? 'no reason given'}\n`);
    return code;
  }
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`  Audit ${c.cyan(report.id)}  ${colorStatus(c, report.status)}  ${scope}\n`);
  if (report.status === 'pending_approval') {
    ctx.stdout.write(`  Approve it with: secureyeoman audit approve ${report.id}\n`);
  }
  return code;
}

// ── schedule ────────────────────────────────────────────────────────────────

async function runSchedule(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/brain/audit/schedule', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch audit schedule: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { schedules } = res.data as { schedules: Record<MemoryAuditScope, string> };
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Audit Schedule')} (cron)\n\n`);
  ctx.stdout.write(`  Daily:    ${schedules.daily}\n`);
  ctx.stdout.write(`  Weekly:   ${schedules.weekly}\n`);
  ctx.stdout.write(`  Monthly:  ${schedules.monthly}\n`);
  ctx.stdout.write('\n');
  return 0;
}

// ── health ──────────────────────────────────────────────────────────────────

async function runHealth(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/brain/audit/health', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch health metrics: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { health } = res.data as { health: MemoryHealthMetrics };
  const c = colorContext(ctx.stdout);
  // The server warns of a degraded memory below 50.
  const score = health.healthScore < 50 ? c.red : c.green;
  const lastAudit = health.lastAuditAt
    ? `${formatTime(health.lastAuditAt)} (${health.lastAuditScope})`
    : 'never';
  ctx.stdout.write(`\n  ${c.bold('Memory Health')}\n\n`);
  ctx.stdout.write(`  Score:              ${score(`${health.healthScore} of 100`)}\n`);
  ctx.stdout.write(`  Memories:           ${health.totalMemories}\n`);
  ctx.stdout.write(`  Knowledge entries:  ${health.totalKnowledge}\n`);
  ctx.stdout.write(`  Average importance: ${health.avgImportance}\n`);
  ctx.stdout.write(`  Low importance:     ${Math.round(health.lowImportanceRatio * 100)}%\n`);
  ctx.stdout.write(`  Expire in 7 days:   ${health.expiringWithin7Days}\n`);
  ctx.stdout.write(`  Last audit:         ${lastAudit}\n`);
  ctx.stdout.write('\n');
  return 0;
}

// ── approve ─────────────────────────────────────────────────────────────────

async function runApprove(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const id = args[0];
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman audit approve <id>\n');
    return 1;
  }
  const path = `/api/v1/brain/audit/reports/${encodeURIComponent(id)}/approve`;
  const res = await apiCall(baseUrl, path, { method: 'POST', token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to approve report: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  ctx.stdout.write(jsonOutput ? JSON.stringify(res.data, null, 2) + '\n' : `  Approved ${id}\n`);
  return 0;
}
