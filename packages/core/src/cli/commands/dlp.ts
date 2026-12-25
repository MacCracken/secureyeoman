/**
 * CLI — dlp command (Data Loss Prevention)
 *
 * Subcommands: classifications, scan, policies, egress, anomalies, watermark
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
} from '../utils.js';

const USAGE = `
Usage: secureyeoman dlp <subcommand> [options]

Subcommands:
  classifications          List classified content, newest first
  scan <file|-> [--destination NAME]
                           Check plain text against the policies for a destination
                           (email, slack, webhook, api, ...; default: api).
                           The server records the check as an egress event.
  policies                 List DLP policies
  egress                   Show egress statistics of the last 24 hours
  anomalies                Show egress anomalies of the last 7 days
  watermark <file|->       Detect watermark in content

Options:
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  -h, --help        Show this help
`;

export const dlpCommand: Command = {
  name: 'dlp',
  aliases: [],
  description: 'Data Loss Prevention management',
  usage: 'secureyeoman dlp <subcommand> [options]',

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
        case 'classifications':
          return await runClassifications(ctx, baseUrl, token, jsonOutput);
        case 'scan':
          return await runScan(ctx, baseUrl, token, jsonOutput, args);
        case 'policies':
          return await runPolicies(ctx, baseUrl, token, jsonOutput);
        case 'egress':
          return await runEgress(ctx, baseUrl, token, jsonOutput);
        case 'anomalies':
          return await runAnomalies(ctx, baseUrl, token, jsonOutput);
        case 'watermark':
          return await runWatermark(ctx, baseUrl, token, jsonOutput, args);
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

// ── classifications ─────────────────────────────────────────────────────────

async function runClassifications(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/security/dlp/classifications?limit=100', {
    token,
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch classifications: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { records, total } = res.data as any;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(
    `\n  ${c.bold('Content Classifications')} (${formatCount(records.length, total)})\n\n`
  );
  for (const r of records) {
    const level = r.classificationLevel;
    const levelColor = level === 'public' ? c.green : level === 'internal' ? c.yellow : c.red;
    ctx.stdout.write(`  ${levelColor(level)}  ${r.contentType}  ${r.contentId}\n`);
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── scan ────────────────────────────────────────────────────────────────────

async function runScan(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const { value: destination = 'api', rest } = extractFlag(args, 'destination');
  const fileArg = rest[0];
  let content: string;

  if (fileArg === '-') {
    const chunks: Buffer[] = [];
    const stdin = process.stdin;
    stdin.resume();
    for await (const chunk of stdin) {
      chunks.push(chunk as Buffer);
    }
    content = Buffer.concat(chunks).toString('utf-8');
  } else if (fileArg) {
    const { readFileSync } = await import('node:fs');
    try {
      content = readFileSync(fileArg, 'utf-8');
    } catch {
      ctx.stderr.write(`Failed to read file: ${fileArg}\n`);
      return 1;
    }
  } else {
    ctx.stderr.write('Usage: secureyeoman dlp scan <file|-> [--destination NAME]\n');
    return 1;
  }

  // The policies look for words and patterns, which a PDF or an office file hides from them.
  if (content.includes('\uFFFD')) {
    ctx.stderr.write('Warning: this is not plain text, so the check can miss what it contains.\n');
  }

  const res = await apiCall(baseUrl, '/api/v1/security/dlp/scan', {
    method: 'POST',
    token,
    body: { content, destination },
  });

  if (!res.ok) {
    ctx.stderr.write(`Scan failed: ${apiErrorMessage(res)}\n`);
    return 1;
  }

  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }

  const result = (res.data as any).scan;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('DLP Scan Result')}\n\n`);
  ctx.stdout.write(`  Destination:  ${destination}\n`);
  ctx.stdout.write(`  Level:        ${result.classificationLevel}\n`);
  ctx.stdout.write(`  Blocked:      ${result.allowed ? c.green('no') : c.red('yes')}\n`);
  if (result.policyName) ctx.stdout.write(`  Policy:       ${result.policyName}\n`);
  for (const finding of result.findings) {
    ctx.stdout.write(`  - ${finding.description}\n`);
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── policies ────────────────────────────────────────────────────────────────

async function runPolicies(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/security/dlp/policies?limit=200', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch DLP policies: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { policies, total } = res.data as any;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('DLP Policies')} (${formatCount(policies.length, total)})\n\n`);
  for (const p of policies) {
    const status = p.enabled ? c.green('enabled') : c.dim('disabled');
    ctx.stdout.write(`  ${c.cyan(p.id)}  ${p.name}  ${p.action}  ${status}\n`);
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── egress ──────────────────────────────────────────────────────────────────

async function runEgress(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/security/dlp/egress/stats', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch egress statistics: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const stats = res.data as any;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Egress Statistics')}\n\n`);
  ctx.stdout.write(`  Total Events:  ${stats.totalEvents}\n`);
  ctx.stdout.write(`  Blocked:       ${stats.byAction.blocked ?? 0}\n`);
  ctx.stdout.write(`  Warned:        ${stats.byAction.warned ?? 0}\n`);
  ctx.stdout.write(`  Allowed:       ${stats.byAction.allowed ?? 0}\n`);
  for (const [destination, count] of Object.entries(stats.byDestination)) {
    ctx.stdout.write(`  To ${destination}: ${count}\n`);
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── anomalies ───────────────────────────────────────────────────────────────

async function runAnomalies(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/security/dlp/egress/anomalies', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch anomalies: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { anomalies } = res.data as any;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Detected Anomalies')} (${anomalies.length})\n\n`);
  for (const a of anomalies) {
    const detail = a.type === 'volume_spike' ? `: ${a.volume} events, ${a.mean} on average` : '';
    ctx.stdout.write(`  ${a.hour}  ${c.yellow(a.type)}${detail}\n`);
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── watermark ───────────────────────────────────────────────────────────────

async function runWatermark(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const fileArg = args[0];
  let content: string;

  if (fileArg === '-') {
    const chunks: Buffer[] = [];
    const stdin = process.stdin;
    stdin.resume();
    for await (const chunk of stdin) {
      chunks.push(chunk as Buffer);
    }
    content = Buffer.concat(chunks).toString('utf-8');
  } else if (fileArg) {
    const { readFileSync } = await import('node:fs');
    try {
      content = readFileSync(fileArg, 'utf-8');
    } catch {
      ctx.stderr.write(`Failed to read file: ${fileArg}\n`);
      return 1;
    }
  } else {
    ctx.stderr.write('Usage: secureyeoman dlp watermark <file|->\n');
    return 1;
  }

  const res = await apiCall(baseUrl, '/api/v1/security/dlp/watermark/detect', {
    method: 'POST',
    token,
    body: { text: content },
  });

  if (!res.ok) {
    ctx.stderr.write(`Watermark detection failed: ${apiErrorMessage(res)}\n`);
    return 1;
  }

  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }

  const { detected } = res.data as any;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Watermark Detection')}\n\n`);
  ctx.stdout.write(`  Detected:  ${detected ? c.green('yes') : c.dim('no')}\n`);
  ctx.stdout.write('\n');
  return 0;
}
