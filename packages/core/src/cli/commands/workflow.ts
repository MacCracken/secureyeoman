/**
 * CLI — workflow command
 *
 * Subcommands: list, show, run, runs, run-detail, cancel, export, import
 */

import { readFileSync, writeFileSync } from 'node:fs';
import type { WorkflowDefinition, WorkflowRun } from '@secureyeoman/shared';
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
Usage: secureyeoman workflow <subcommand> [options]

Subcommands:
  list                     List workflow definitions (at most 100)
  show <id>                Show workflow details
  run <id> [--input JSON]  Trigger a workflow run
  runs <id>                List the latest runs of a workflow (at most 100)
  run-detail <runId>       Get run details
  cancel <runId>           Cancel a running workflow
  export <id> [--out FILE] Export workflow definition
  import <file>            Import workflow from file

Options:
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  -h, --help        Show this help
`;

export const workflowCommand: Command = {
  name: 'workflow',
  aliases: ['wf'],
  description: 'Workflow management and execution',
  usage: 'secureyeoman workflow <subcommand> [options]',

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
        case 'runs':
          return await runRuns(ctx, baseUrl, token, jsonOutput, args);
        case 'run-detail':
          return await runRunDetail(ctx, baseUrl, token, jsonOutput, args);
        case 'cancel':
          return await runCancel(ctx, baseUrl, token, jsonOutput, args);
        case 'export':
          return await runExport(ctx, baseUrl, token, jsonOutput, args);
        case 'import':
          return await runImport(ctx, baseUrl, token, jsonOutput, args);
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
  const res = await apiCall(baseUrl, '/api/v1/workflows?limit=100', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch workflows: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { definitions, total } = res.data as { definitions: WorkflowDefinition[]; total: number };
  if (definitions.length === 0) {
    ctx.stdout.write('  No workflows found.\n');
    return 0;
  }
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Workflows')} (${formatCount(definitions.length, total)})\n\n`);
  for (const wf of definitions) {
    const state = wf.isEnabled ? c.green('enabled') : c.yellow('disabled');
    ctx.stdout.write(`  ${c.cyan(wf.id)}  ${wf.name}  ${state}  ${wf.steps.length} steps\n`);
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
    ctx.stderr.write('Usage: secureyeoman workflow show <id>\n');
    return 1;
  }
  const res = await apiCall(baseUrl, `/api/v1/workflows/${encodeURIComponent(id)}`, { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch workflow: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { definition: wf } = res.data as { definition: WorkflowDefinition };
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Workflow Details')}\n\n`);
  ctx.stdout.write(`  ID:          ${wf.id}\n`);
  ctx.stdout.write(`  Name:        ${wf.name}\n`);
  ctx.stdout.write(`  Status:      ${wf.isEnabled ? 'enabled' : 'disabled'}\n`);
  ctx.stdout.write(`  Steps:       ${wf.steps.length}\n`);
  if (wf.description) {
    ctx.stdout.write(`  Description: ${wf.description}\n`);
  }
  ctx.stdout.write(`  Created:     ${formatTime(wf.createdAt)}\n`);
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
  const inputResult = extractFlag(args, 'input', 'i');
  const id = inputResult.rest[0];
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman workflow run <id> [--input JSON]\n');
    return 1;
  }

  let input: Record<string, unknown> | undefined;
  if (inputResult.value) {
    try {
      input = JSON.parse(inputResult.value);
    } catch {
      ctx.stderr.write('Invalid JSON for --input\n');
      return 1;
    }
  }

  const res = await apiCall(baseUrl, `/api/v1/workflows/${encodeURIComponent(id)}/run`, {
    method: 'POST',
    token,
    body: input ? { input } : undefined,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to trigger run: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { run } = res.data as { run: WorkflowRun };
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`  ${c.green('Triggered')} run ${run.id}\n`);
  return 0;
}

// ── runs ──────────────────────────────────────────────────────────────────────

async function runRuns(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const id = args[0];
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman workflow runs <id>\n');
    return 1;
  }
  const res = await apiCall(baseUrl, `/api/v1/workflows/${encodeURIComponent(id)}/runs?limit=100`, {
    token,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch runs: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { runs, total } = res.data as { runs: WorkflowRun[]; total: number };
  if (runs.length === 0) {
    ctx.stdout.write('  No runs found.\n');
    return 0;
  }
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Workflow Runs')} (${formatCount(runs.length, total)})\n\n`);
  for (const r of runs) {
    const statusColor =
      r.status === 'completed' ? c.green : r.status === 'failed' ? c.red : c.yellow;
    ctx.stdout.write(`  ${c.cyan(r.id)}  ${statusColor(r.status)}  ${formatTime(r.createdAt)}\n`);
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── run-detail ────────────────────────────────────────────────────────────────

async function runRunDetail(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const runId = args[0];
  if (!runId) {
    ctx.stderr.write('Usage: secureyeoman workflow run-detail <runId>\n');
    return 1;
  }
  const res = await apiCall(baseUrl, `/api/v1/workflows/runs/${encodeURIComponent(runId)}`, {
    token,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch run details: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { run } = res.data as { run: WorkflowRun };
  const c = colorContext(ctx.stdout);
  const statusColor =
    run.status === 'completed' ? c.green : run.status === 'failed' ? c.red : c.yellow;
  ctx.stdout.write(`\n  ${c.bold('Run Details')}\n\n`);
  ctx.stdout.write(`  Run ID:    ${run.id}\n`);
  ctx.stdout.write(`  Status:    ${statusColor(run.status)}\n`);
  if (run.startedAt) {
    ctx.stdout.write(`  Started:   ${formatTime(run.startedAt)}\n`);
  }
  if (run.completedAt) {
    ctx.stdout.write(`  Finished:  ${formatTime(run.completedAt)}\n`);
  }
  if (run.error) {
    ctx.stdout.write(`  Error:     ${c.red(run.error)}\n`);
  }
  for (const step of run.stepRuns ?? []) {
    const error = step.error ? `  ${c.red(step.error)}` : '';
    ctx.stdout.write(`  Step:      ${step.stepName}  ${step.status}${error}\n`);
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── cancel ────────────────────────────────────────────────────────────────────

async function runCancel(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const runId = args[0];
  if (!runId) {
    ctx.stderr.write('Usage: secureyeoman workflow cancel <runId>\n');
    return 1;
  }
  const res = await apiCall(baseUrl, `/api/v1/workflows/runs/${encodeURIComponent(runId)}`, {
    method: 'DELETE',
    token,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to cancel run: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  // A run that has already ended comes back as it is.
  const { run } = res.data as { run: WorkflowRun };
  const cancelled = run.status === 'cancelled';
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
  } else if (cancelled) {
    ctx.stdout.write(`  Cancelled run ${runId}\n`);
  } else {
    ctx.stderr.write(`Run ${runId} is already ${run.status}\n`);
  }
  return cancelled ? 0 : 1;
}

// ── export ────────────────────────────────────────────────────────────────────

async function runExport(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  _jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const outResult = extractFlag(args, 'out', 'o');
  const id = outResult.rest[0];
  if (!id) {
    ctx.stderr.write('Usage: secureyeoman workflow export <id> [--out FILE]\n');
    return 1;
  }
  const res = await apiCall(baseUrl, `/api/v1/workflows/${encodeURIComponent(id)}/export`, {
    token,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to export workflow: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  const output = JSON.stringify(res.data, null, 2) + '\n';
  if (outResult.value) {
    writeFileSync(outResult.value, output, 'utf-8');
    ctx.stdout.write(`  Exported to ${outResult.value}\n`);
  } else {
    ctx.stdout.write(output);
  }
  return 0;
}

// ── import ────────────────────────────────────────────────────────────────────

async function runImport(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const file = args[0];
  if (!file) {
    ctx.stderr.write('Usage: secureyeoman workflow import <file>\n');
    return 1;
  }

  let content: string;
  try {
    content = readFileSync(file, 'utf-8');
  } catch {
    ctx.stderr.write(`Failed to read file: ${file}\n`);
    return 1;
  }

  let workflow: unknown;
  try {
    workflow = JSON.parse(content);
  } catch {
    ctx.stderr.write('File does not contain valid JSON\n');
    return 1;
  }

  const res = await apiCall(baseUrl, '/api/v1/workflows/import', {
    method: 'POST',
    token,
    body: { workflow },
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to import workflow: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { definition, compatibility } = res.data as {
    definition: WorkflowDefinition;
    compatibility: { gaps: Record<string, string[]> };
  };
  ctx.stdout.write(`  Imported workflow ${definition.name} (${definition.id})\n`);
  for (const [kind, names] of Object.entries(compatibility.gaps)) {
    ctx.stdout.write(`  Needs ${kind}: ${names.join(', ')}\n`);
  }
  return 0;
}
