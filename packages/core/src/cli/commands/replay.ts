/**
 * CLI — replay command (Agent Replay & Debugging)
 *
 * Subcommands: list, show, summary, chain, diff, delete
 */

import type { ExecutionTrace, TraceDiff } from '@secureyeoman/shared';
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
  unwrap,
} from '../utils.js';

const USAGE = `
Usage: secureyeoman replay <subcommand> [options]

Subcommands:
  list                     List agent traces
  show <traceId>           Show full trace details
  summary <traceId>        Show trace stats (tokens, cost, tools)
  chain <traceId>          Show replay chain/ancestry
  diff <traceA> <traceB>   Compare two traces
  delete <traceId>         Delete a trace record

Options:
  --limit <n>       Number of traces to list (default: 50, at most 200)
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  -h, --help        Show this help
`;

const TRACES = '/api/v1/agent-replay/traces';

const tracePath = (traceId: string) => `${TRACES}/${encodeURIComponent(traceId)}`;

const outcome = (c: ReturnType<typeof colorContext>, success: boolean) =>
  success ? c.green('succeeded') : c.red('failed');

export const replayCommand: Command = {
  name: 'replay',
  aliases: [],
  description: 'Agent replay trace inspection and debugging',
  usage: 'secureyeoman replay <subcommand> [options]',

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
        case 'summary':
          return await runSummary(ctx, baseUrl, token, jsonOutput, args);
        case 'chain':
          return await runChain(ctx, baseUrl, token, jsonOutput, args);
        case 'diff':
          return await runDiff(ctx, baseUrl, token, jsonOutput, args);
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

// ── list ──────────────────────────────────────────────────────────────────────

async function runList(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const limit = extractFlag(args, 'limit').value;
  const query = limit ? `?limit=${encodeURIComponent(limit)}` : '';
  const res = await apiCall(baseUrl, `${TRACES}${query}`, { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch traces: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const items = unwrap<ExecutionTrace[]>(res.data, 'items');
  const { total = items.length } = res.data as { total?: number };
  if (items.length === 0) {
    ctx.stdout.write('  No traces found.\n');
    return 0;
  }
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Agent Traces')} (${formatCount(items.length, total)})\n\n`);
  for (const t of items) {
    ctx.stdout.write(
      `  ${c.cyan(t.id)}  ${outcome(c, t.success)}  ${t.provider}/${t.model}  ${formatTime(t.createdAt)}\n`
    );
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── show ──────────────────────────────────────────────────────────────────────

async function runShow(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const traceId = args[0];
  if (!traceId) {
    ctx.stderr.write('Usage: secureyeoman replay show <traceId>\n');
    return 1;
  }
  const res = await apiCall(baseUrl, tracePath(traceId), { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch trace: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const trace = res.data as ExecutionTrace;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Trace Details')}\n\n`);
  ctx.stdout.write(`  ID:           ${c.cyan(trace.id)}\n`);
  ctx.stdout.write(`  Personality:  ${trace.personalityName ?? 'n/a'}\n`);
  ctx.stdout.write(`  Model:        ${trace.provider}/${trace.model}\n`);
  ctx.stdout.write(`  Status:       ${outcome(c, trace.success)}\n`);
  if (trace.errorMessage) {
    ctx.stdout.write(`  Error:        ${trace.errorMessage}\n`);
  }
  ctx.stdout.write(`  Created:      ${formatTime(trace.createdAt)}\n`);
  ctx.stdout.write(`  Steps:        ${trace.steps.length}\n`);
  for (const step of trace.steps) {
    const name = step.type === 'tool_call' ? ` ${step.toolName}` : '';
    ctx.stdout.write(`    ${step.index}. ${step.type}${name}\n`);
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── summary ───────────────────────────────────────────────────────────────────

async function runSummary(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const traceId = args[0];
  if (!traceId) {
    ctx.stderr.write('Usage: secureyeoman replay summary <traceId>\n');
    return 1;
  }
  const res = await apiCall(baseUrl, `${tracePath(traceId)}/summary`, { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch summary: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const summary = res.data as {
    success: boolean;
    totalTokens: number;
    totalCostUsd: number;
    totalDurationMs: number;
    stepCount: number;
    errorCount: number;
    toolNames: string[];
  };
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Trace Summary')}\n\n`);
  ctx.stdout.write(`  Status:    ${outcome(c, summary.success)}\n`);
  ctx.stdout.write(`  Tokens:    ${summary.totalTokens}\n`);
  ctx.stdout.write(`  Cost:      $${summary.totalCostUsd.toFixed(4)}\n`);
  ctx.stdout.write(`  Duration:  ${summary.totalDurationMs}ms\n`);
  ctx.stdout.write(`  Steps:     ${summary.stepCount}\n`);
  ctx.stdout.write(`  Errors:    ${summary.errorCount}\n`);
  ctx.stdout.write(`  Tools:     ${summary.toolNames.join(', ') || 'none'}\n`);
  ctx.stdout.write('\n');
  return 0;
}

// ── chain ─────────────────────────────────────────────────────────────────────

async function runChain(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const traceId = args[0];
  if (!traceId) {
    ctx.stderr.write('Usage: secureyeoman replay chain <traceId>\n');
    return 1;
  }
  const res = await apiCall(baseUrl, `${tracePath(traceId)}/chain`, { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch chain: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  const { chain } = res.data as { chain: ExecutionTrace[] };
  // The trace itself is a part of its chain: only an unknown one has none.
  if (chain.length === 0) {
    ctx.stderr.write(`Trace not found: ${traceId}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Replay Chain')} (${chain.length} entries)\n\n`);
  for (const entry of chain) {
    ctx.stdout.write(
      `  ${c.cyan(entry.id)}  ${outcome(c, entry.success)}  ${formatTime(entry.createdAt)}\n`
    );
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── diff ──────────────────────────────────────────────────────────────────────

async function runDiff(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const traceA = args[0];
  const traceB = args[1];
  if (!traceA || !traceB) {
    ctx.stderr.write('Usage: secureyeoman replay diff <traceA> <traceB>\n');
    return 1;
  }
  const query = new URLSearchParams({ traceA, traceB }).toString();
  const res = await apiCall(baseUrl, `/api/v1/agent-replay/diff?${query}`, { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch diff: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const diff = res.data as TraceDiff;
  const changedSteps = diff.stepAlignment.filter((step) => step.match !== 'exact');
  const changedTools = diff.toolCallDiffs.filter((tool) => tool.status !== 'same');
  const signed = (n: number, digits = 0) => `${n > 0 ? '+' : ''}${n.toFixed(digits)}`;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Trace Diff')}\n\n`);
  ctx.stdout.write(`  Trace A:   ${c.cyan(diff.traceA.id)}  ${diff.traceA.model}\n`);
  ctx.stdout.write(`  Trace B:   ${c.cyan(diff.traceB.id)}  ${diff.traceB.model}\n`);
  ctx.stdout.write(`  Output:    ${diff.outputMatch ? 'same' : 'differs'}\n`);
  ctx.stdout.write(`  Duration:  ${signed(diff.durationDiffMs)}ms\n`);
  ctx.stdout.write(`  Tokens:    ${signed(diff.tokenDiff)}\n`);
  ctx.stdout.write(`  Cost:      ${signed(diff.costDiff, 4)} USD\n`);
  ctx.stdout.write(`  Steps:     ${changedSteps.length} of ${diff.stepAlignment.length} differ\n`);
  for (const step of changedSteps) {
    ctx.stdout.write(`    ${step.summary}\n`);
  }
  for (const tool of changedTools) {
    ctx.stdout.write(`  Tool:      ${tool.toolName} ${tool.status.replaceAll('_', ' ')}\n`);
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── delete ────────────────────────────────────────────────────────────────────

async function runDelete(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const traceId = args[0];
  if (!traceId) {
    ctx.stderr.write('Usage: secureyeoman replay delete <traceId>\n');
    return 1;
  }
  const res = await apiCall(baseUrl, tracePath(traceId), { method: 'DELETE', token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to delete trace: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  ctx.stdout.write(`  Deleted trace ${traceId}\n`);
  return 0;
}
