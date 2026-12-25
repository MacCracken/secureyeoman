/**
 * CLI — guardrail command (Phase 143)
 *
 * Subcommands: filters, toggle, metrics, reset-metrics, test
 */

import type { GuardrailMetricsSnapshot } from '@secureyeoman/shared';
import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  extractFlag,
  apiCall,
  apiErrorMessage,
  colorContext,
  handleLicenseError,
} from '../utils.js';

const USAGE = `
Usage: secureyeoman guardrail <subcommand> [options]

Subcommands:
  filters                  List all registered guardrail filters
  toggle <filterId>        Switch a filter on or off, until the server restarts
  metrics                  Show filter execution metrics
  reset-metrics            Reset metrics counters
  test <content> [--direction input|output]
                           Show what the filters find in the content

Options:
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  -d, --direction <dir>  Pipeline direction (input or output, default: input)
  -h, --help        Show this help
`;

export const guardrailCommand: Command = {
  name: 'guardrail',
  aliases: ['gr'],
  description: 'Guardrail pipeline filter management and testing',
  usage: 'secureyeoman guardrail <subcommand> [options]',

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
        case 'filters':
          return await runFilters(ctx, baseUrl, token, jsonOutput);
        case 'toggle':
          return await runToggle(ctx, baseUrl, token, jsonOutput, args);
        case 'metrics':
          return await runMetrics(ctx, baseUrl, token, jsonOutput);
        case 'reset-metrics':
          return await runResetMetrics(ctx, baseUrl, token, jsonOutput);
        case 'test':
          return await runTest(ctx, baseUrl, token, jsonOutput, args);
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

// ── filters ─────────────────────────────────────────────────────────────────

async function runFilters(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/security/guardrail-pipeline/filters', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch guardrail filters: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const filters = (res.data as any)?.filters ?? [];
  if (filters.length === 0) {
    ctx.stdout.write('  No guardrail filters registered.\n');
    return 0;
  }
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Guardrail Filters')} (${filters.length})\n\n`);
  for (const f of filters) {
    const status = f.enabled ? c.green('enabled') : c.red('disabled');
    ctx.stdout.write(
      `  ${c.cyan(f.id)}  ${f.name ?? ''}  ${status}  priority=${f.priority ?? 0}\n`
    );
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── toggle ──────────────────────────────────────────────────────────────────

async function runToggle(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const filterId = args[0];
  if (!filterId) {
    ctx.stderr.write('Usage: secureyeoman guardrail toggle <filterId>\n');
    return 1;
  }
  // The route sets a state, so the present one is needed first.
  const list = await apiCall(baseUrl, '/api/v1/security/guardrail-pipeline/filters', { token });
  if (!list.ok) {
    ctx.stderr.write(`Failed to toggle filter: ${apiErrorMessage(list)}\n`);
    return 1;
  }
  const filter = (list.data as any).filters.find((f: any) => f.id === filterId);
  if (!filter) {
    ctx.stderr.write(`Filter not found: ${filterId}\n`);
    return 1;
  }
  const res = await apiCall(
    baseUrl,
    `/api/v1/security/guardrail-pipeline/filters/${encodeURIComponent(filterId)}/toggle`,
    { method: 'PUT', token, body: { enabled: !filter.enabled } }
  );
  if (!res.ok) {
    ctx.stderr.write(`Failed to toggle filter: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const c = colorContext(ctx.stdout);
  const enabled = (res.data as any)?.enabled;
  const status = enabled ? c.green('enabled') : c.red('disabled');
  ctx.stdout.write(`  Filter ${filterId} is now ${status}\n`);
  return 0;
}

// ── metrics ─────────────────────────────────────────────────────────────────

async function runMetrics(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/security/guardrail-pipeline/metrics', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch guardrail metrics: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { filters } = res.data as GuardrailMetricsSnapshot;
  const sum = (key: 'totalExecutions' | 'totalBlocks') => filters.reduce((n, f) => n + f[key], 0);
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Guardrail Metrics')}\n\n`);
  ctx.stdout.write(`  Total Executions:  ${sum('totalExecutions')}\n`);
  ctx.stdout.write(`  Total Blocked:     ${sum('totalBlocks')}\n`);
  if (filters.length > 0) {
    ctx.stdout.write(`\n  ${c.bold('By Filter')}\n\n`);
    for (const f of filters) {
      ctx.stdout.write(
        `  ${c.cyan(f.filterId)}  exec=${f.totalExecutions}  blocked=${f.totalBlocks}` +
          `  findings=${f.totalFindings}  errors=${f.errorCount}  avg=${f.avgDurationMs}ms\n`
      );
    }
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── reset-metrics ───────────────────────────────────────────────────────────

async function runResetMetrics(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/security/guardrail-pipeline/metrics/reset', {
    method: 'POST',
    token,
  });
  if (!res.ok) {
    if (handleLicenseError(res, ctx.stderr)) return 1;
    ctx.stderr.write(`Failed to reset guardrail metrics: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  ctx.stdout.write('  Guardrail metrics reset successfully.\n');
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
  const directionResult = extractFlag(args, 'direction', 'd');
  const restArgs = directionResult.rest;
  const direction = directionResult.value ?? 'input';
  const content = restArgs[0];

  if (!content || !['input', 'output'].includes(direction)) {
    ctx.stderr.write('Usage: secureyeoman guardrail test <content> [--direction input|output]\n');
    return 1;
  }

  const res = await apiCall(baseUrl, '/api/v1/security/guardrail-pipeline/test', {
    method: 'POST',
    token,
    body: { text: content, direction },
  });
  if (!res.ok) {
    ctx.stderr.write(`Guardrail test failed: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const result = res.data as any;
  const c = colorContext(ctx.stdout);
  // The test is a dry run, which the server always reports as passed.
  const blocked =
    result.findings.some((f: any) => f.action === 'block') ||
    result.filterMetrics?.some((m: any) => m.action === 'blocked');
  const verdict = blocked
    ? c.red('block')
    : result.findings.length > 0
      ? c.yellow('findings, not blocked')
      : c.green('pass');
  ctx.stdout.write(`\n  ${c.bold('Guardrail Test Result')}\n\n`);
  ctx.stdout.write(`  Direction:  ${direction}\n`);
  ctx.stdout.write(`  Verdict:    ${verdict}\n`);
  if (result.filterMetrics) ctx.stdout.write(`  Filters:    ${result.filterMetrics.length}\n`);
  if (result.findings.length > 0) {
    ctx.stdout.write(`\n  ${c.bold('Findings')}\n\n`);
    for (const f of result.findings) {
      ctx.stdout.write(`  ${c.red(`[${f.filterId}]`)} ${f.action}: ${f.detail}\n`);
    }
  } else if (!result.filterMetrics?.length) {
    // Without this, "pass" of a pipeline that is switched off would look like a clean result.
    ctx.stderr.write(
      'The server reports no filter that ran. The pipeline is off unless ' +
        'security.guardrailPipeline.enabled is set in secureyeoman.yaml.\n'
    );
  }
  ctx.stdout.write('\n');
  return 0;
}
