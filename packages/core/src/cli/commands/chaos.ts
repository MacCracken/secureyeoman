/**
 * CLI — chaos command (Chaos Engineering Toolkit)
 *
 * Subcommands: list, show, run, abort, results, status
 */

import type { ChaosExperiment, ChaosExperimentResult } from '@secureyeoman/shared';
import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  apiCall,
  apiErrorMessage,
  colorContext,
  formatCount,
  formatTime,
  LONG_TIMEOUT_MS,
} from '../utils.js';

const USAGE = `
Usage: secureyeoman chaos <subcommand> [options]

Subcommands:
  list                     List chaos experiments
  show <id>                Show experiment details
  run <id>                 Execute experiment and wait for its result
  abort <id>               Abort running experiment
  results <id>             Show experiment results
  status                   Show chaos system status

Options:
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  -h, --help        Show this help
`;

const experimentPath = (id: string) => `/api/v1/chaos/experiments/${encodeURIComponent(id)}`;

/** The status of an experiment or of a result, in color. */
function colorStatus(c: ReturnType<typeof colorContext>, status: string): string {
  switch (status) {
    case 'running':
      return c.yellow(status);
    case 'completed':
    case 'passed':
      return c.green(status);
    case 'failed':
      return c.red(status);
    default:
      return c.dim(status);
  }
}

export const chaosCommand: Command = {
  name: 'chaos',
  aliases: [],
  description: 'Chaos engineering experiment management',
  usage: 'secureyeoman chaos <subcommand> [options]',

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
        case 'run':
          return await runRun(ctx, baseUrl, token, jsonOutput, args);
        case 'abort':
          return await runAbort(ctx, baseUrl, token, jsonOutput, args);
        case 'results':
          return await runResults(ctx, baseUrl, token, jsonOutput, args);
        case 'status':
          return await runStatus(ctx, baseUrl, token, jsonOutput);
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
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/chaos/experiments?limit=200', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch experiments: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  // The gateway answers { items, total }, sy-core a bare array.
  const data = res.data as { items: ChaosExperiment[]; total: number } | ChaosExperiment[];
  const { items: experiments, total } = Array.isArray(data)
    ? { items: data, total: undefined }
    : data;
  if (experiments.length === 0) {
    ctx.stdout.write('  No chaos experiments found.\n');
    return 0;
  }
  const c = colorContext(ctx.stdout);
  const count = formatCount(experiments.length, total);
  ctx.stdout.write(`\n  ${c.bold('Chaos Experiments')} (${count})\n\n`);
  for (const exp of experiments) {
    ctx.stdout.write(`  ${c.cyan(exp.id)}  ${colorStatus(c, exp.status)}  ${exp.name}\n`);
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
  const id = args[0];
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman chaos show <id>\n');
    return 1;
  }
  const res = await apiCall(baseUrl, experimentPath(id), { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch experiment: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  // An experiment of sy-core has one fault, without rules.
  const exp = res.data as Omit<ChaosExperiment, 'rules'> &
    (
      { rules: ChaosExperiment['rules'] } | { rules?: undefined; target: string; faultType: string }
    );
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Experiment Details')}\n\n`);
  ctx.stdout.write(`  ID:          ${exp.id}\n`);
  ctx.stdout.write(`  Name:        ${exp.name}\n`);
  if (exp.description) ctx.stdout.write(`  Description: ${exp.description}\n`);
  ctx.stdout.write(`  Status:      ${colorStatus(c, exp.status)}\n`);
  ctx.stdout.write(`  Created:     ${formatTime(exp.createdAt)}\n`);
  ctx.stdout.write(`  Faults:\n`);
  if (exp.rules) {
    for (const { fault, targetType, targetId, enabled } of exp.rules) {
      const off = enabled ? '' : c.dim(' (disabled)');
      ctx.stdout.write(`    ${fault.type} on ${targetType} ${targetId}${off}\n`);
    }
  } else {
    ctx.stdout.write(`    ${exp.faultType} on ${exp.target}\n`);
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── run ───────────────────────────────────────────────────────────────────────

async function runRun(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const id = args[0];
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman chaos run <id>\n');
    return 1;
  }
  const res = await apiCall(baseUrl, `${experimentPath(id)}/run`, {
    method: 'POST',
    token,
    // The gateway answers when the experiment is over.
    timeoutMs: LONG_TIMEOUT_MS,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to execute experiment: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  const { status, summary } = res.data as ChaosExperimentResult;
  const code = status === 'failed' || status === 'aborted' ? 1 : 0;
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return code;
  }
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`  Experiment ${id}: ${colorStatus(c, status)}\n`);
  if (summary) ctx.stdout.write(`  ${summary}\n`);
  return code;
}

// ── abort ─────────────────────────────────────────────────────────────────────

async function runAbort(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const id = args[0];
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman chaos abort <id>\n');
    return 1;
  }
  const res = await apiCall(baseUrl, `${experimentPath(id)}/abort`, { method: 'POST', token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to abort experiment: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  ctx.stdout.write(
    jsonOutput ? JSON.stringify(res.data, null, 2) + '\n' : `  Experiment ${id} aborted\n`
  );
  return 0;
}

// ── results ───────────────────────────────────────────────────────────────────

async function runResults(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const id = args[0];
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman chaos results <id>\n');
    return 1;
  }
  const res = await apiCall(baseUrl, `${experimentPath(id)}/results`, { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch results: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  // sy-core keeps no results yet: it answers without items.
  const { items: results = [] } = res.data as { items?: ChaosExperimentResult[] };
  if (results.length === 0) {
    ctx.stdout.write('  No results found.\n');
    return 0;
  }
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Experiment Results')} (${results.length})\n\n`);
  for (const r of results) {
    ctx.stdout.write(
      `  ${formatTime(r.startedAt)}  ${colorStatus(c, r.status)}  ${r.durationMs}ms  ${r.summary}\n`
    );
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── status ────────────────────────────────────────────────────────────────────

async function runStatus(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/chaos/status', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch chaos status: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  // sy-core answers with a status of the engine instead.
  const data = res.data as
    { enabled: boolean; runningExperiments: number } | { enabled?: undefined; status: string };
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Chaos System Status')}\n\n`);
  if (data.enabled === undefined) {
    ctx.stdout.write(`  Status:      ${data.status}\n`);
  } else {
    ctx.stdout.write(`  Enabled:     ${data.enabled ? c.green('yes') : c.red('no')}\n`);
    ctx.stdout.write(`  Running:     ${data.runningExperiments}\n`);
  }
  ctx.stdout.write('\n');
  return 0;
}
