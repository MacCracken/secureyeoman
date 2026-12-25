/**
 * CLI — sandbox command (Phase 116)
 *
 * Subcommands: scan, quarantine, policy, threats, stats
 */

import type { Command, CommandContext } from '../router.js';
import {
  extractBoolFlag,
  extractCommonFlags,
  extractFlag,
  apiCall,
  apiErrorMessage,
  colorContext,
} from '../utils.js';

const USAGE = `
Usage: secureyeoman sandbox <subcommand> [options]

Subcommands:
  scan <file|->          Scan a file or stdin for threats
  quarantine <action>    Manage quarantined artifacts (list|approve|delete)
  policy show            Show current externalization policy
  threats                List known threat patterns
  stats                  Show scan statistics
  config                 Show sandbox runtime configuration and capabilities
  config set technology <name>
                         Switch the sandbox technology of the running server

Options:
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  --type <mime>     Type of the scanned content (default: text/plain)
  --source <name>   Source to record for the scan (default: cli)
  -h, --help        Show this help
`;

export const sandboxCommand: Command = {
  name: 'sandbox',
  aliases: ['sbx'],
  description: 'Sandbox artifact scanning and quarantine management',
  usage: 'secureyeoman sandbox <subcommand> [options]',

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
        case 'scan':
          return await runScan(ctx, baseUrl, token, jsonOutput, args);
        case 'quarantine':
          return await runQuarantine(ctx, baseUrl, token, jsonOutput, args);
        case 'policy':
          return await runPolicy(ctx, baseUrl, token, jsonOutput);
        case 'threats':
          return await runThreats(ctx, baseUrl, token, jsonOutput);
        case 'stats':
          return await runStats(ctx, baseUrl, token, jsonOutput);
        case 'config':
          return await runConfig(ctx, baseUrl, token, jsonOutput, args);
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

// ── scan ─────────────────────────────────────────────────────────────────────

async function runScan(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  let content: string;

  const typeResult = extractFlag(args, 'type', 't');
  const sourceResult = extractFlag(typeResult.rest, 'source', 's');
  const fileArg = sourceResult.rest[0];

  if (fileArg === '-') {
    // Read from stdin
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
    ctx.stderr.write(
      'Usage: secureyeoman sandbox scan <file|-> [--type <mime>] [--source <context>]\n'
    );
    return 1;
  }

  const res = await apiCall(baseUrl, '/api/v1/sandbox/scan', {
    method: 'POST',
    token,
    body: {
      content,
      type: typeResult.value ?? 'text/plain',
      sourceContext: sourceResult.value ?? 'cli',
    },
  });

  if (!res.ok) {
    ctx.stderr.write(`Scan failed: ${apiErrorMessage(res)}\n`);
    return 1;
  }

  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }

  const result = (res.data as any)?.scanResult;
  if (!result) {
    ctx.stderr.write('No scan result returned\n');
    return 1;
  }

  const c = colorContext(ctx.stdout);
  const verdictColor =
    result.verdict === 'pass' ? c.green : result.verdict === 'block' ? c.red : c.yellow;
  ctx.stdout.write(`\n  ${c.bold('Scan Result')}\n\n`);
  ctx.stdout.write(`  Verdict:   ${verdictColor(result.verdict)}\n`);
  ctx.stdout.write(`  Severity:  ${result.worstSeverity}\n`);
  ctx.stdout.write(`  Findings:  ${result.findings?.length ?? 0}\n`);
  ctx.stdout.write(`  Duration:  ${result.scanDurationMs}ms\n`);

  if (result.threatAssessment) {
    const ta = result.threatAssessment;
    ctx.stdout.write(`  Intent:    ${ta.intentScore} (${ta.classification})\n`);
    ctx.stdout.write(`  Tier:      ${ta.escalationTier}\n`);
    if (ta.matchedPatterns?.length) {
      ctx.stdout.write(`  Patterns:  ${ta.matchedPatterns.join(', ')}\n`);
    }
  }

  if (result.findings?.length > 0) {
    ctx.stdout.write(`\n  ${c.bold('Findings')}\n\n`);
    for (const f of result.findings.slice(0, 20)) {
      const sevColor = f.severity === 'critical' ? c.red : f.severity === 'high' ? c.yellow : c.dim;
      ctx.stdout.write(`  ${sevColor(`[${f.severity}]`)} ${f.category}: ${f.message}\n`);
    }
    if (result.findings.length > 20) {
      ctx.stdout.write(`  ... and ${result.findings.length - 20} more\n`);
    }
  }

  ctx.stdout.write('\n');
  return 0;
}

// ── quarantine ───────────────────────────────────────────────────────────────

async function runQuarantine(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const action = args[0] ?? 'list';

  if (action === 'list') {
    const res = await apiCall(baseUrl, '/api/v1/sandbox/quarantine', { token });
    if (!res.ok) {
      ctx.stderr.write(`Failed to fetch quarantine items: ${apiErrorMessage(res)}\n`);
      return 1;
    }
    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
      return 0;
    }
    const items = (res.data as any)?.items ?? [];
    if (items.length === 0) {
      ctx.stdout.write('  No quarantined items.\n');
      return 0;
    }
    const c = colorContext(ctx.stdout);
    ctx.stdout.write(`\n  ${c.bold('Quarantined Artifacts')} (${items.length})\n\n`);
    for (const item of items) {
      ctx.stdout.write(
        `  ${c.cyan(item.id)}  ${item.status ?? 'quarantined'}  ${item.sourceContext ?? ''}\n`
      );
    }
    ctx.stdout.write('\n');
    return 0;
  }

  if (action === 'approve') {
    const id = args[1];
    if (!id) {
      ctx.stderr.write('Usage: secureyeoman sandbox quarantine approve <id>\n');
      return 1;
    }
    const res = await apiCall(
      baseUrl,
      `/api/v1/sandbox/quarantine/${encodeURIComponent(id)}/approve`,
      {
        method: 'POST',
        token,
      }
    );
    if (!res.ok) {
      ctx.stderr.write(`Failed to approve: ${apiErrorMessage(res)}\n`);
      return 1;
    }
    ctx.stdout.write(jsonOutput ? JSON.stringify(res.data, null, 2) + '\n' : `  Approved ${id}\n`);
    return 0;
  }

  if (action === 'delete') {
    const id = args[1];
    if (!id) {
      ctx.stderr.write('Usage: secureyeoman sandbox quarantine delete <id>\n');
      return 1;
    }
    const res = await apiCall(baseUrl, `/api/v1/sandbox/quarantine/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      token,
    });
    if (!res.ok) {
      ctx.stderr.write(`Failed to delete: ${apiErrorMessage(res)}\n`);
      return 1;
    }
    ctx.stdout.write(jsonOutput ? `${JSON.stringify({ deleted: id })}\n` : `  Deleted ${id}\n`);
    return 0;
  }

  ctx.stderr.write(`Unknown quarantine action: ${action}\n`);
  return 1;
}

// ── policy ───────────────────────────────────────────────────────────────────

async function runPolicy(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/sandbox/policy', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch policy: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const pol = (res.data as any)?.policy;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Externalization Policy')}\n\n`);
  ctx.stdout.write(`  Enabled:         ${pol?.enabled ? c.green('yes') : c.red('no')}\n`);
  ctx.stdout.write(`  Max Artifact:    ${pol?.maxArtifactSizeBytes ?? 0} bytes\n`);
  ctx.stdout.write(`  Redact Secrets:  ${pol?.redactSecrets ? 'yes' : 'no'}\n`);
  ctx.stdout.write('\n');
  return 0;
}

// ── threats ──────────────────────────────────────────────────────────────────

async function runThreats(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/sandbox/threats', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch threat intelligence: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const data = res.data as any;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(
    `\n  ${c.bold('Threat Intelligence')} (${data?.patternCount ?? 0} patterns)\n\n`
  );
  ctx.stdout.write(`  Categories: ${(data?.categories ?? []).join(', ')}\n`);
  ctx.stdout.write(`  Kill Chain:  ${(data?.stages ?? []).join(', ')}\n\n`);

  for (const p of data?.patterns ?? []) {
    ctx.stdout.write(`  ${c.cyan(p.id)}  ${p.name}  [${p.category}]  w=${p.intentWeight}\n`);
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── stats ────────────────────────────────────────────────────────────────────

async function runStats(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/sandbox/scans/stats', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch scan stats: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const stats = (res.data as any)?.stats;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Scan Statistics')}\n\n`);
  ctx.stdout.write(`  Total Scans:    ${stats?.total ?? 0}\n`);
  if (stats?.byVerdict) {
    ctx.stdout.write(`  By Verdict:\n`);
    for (const [k, v] of Object.entries(stats.byVerdict)) {
      ctx.stdout.write(`    ${k}: ${v}\n`);
    }
  }
  if (stats?.bySeverity) {
    ctx.stdout.write(`  By Severity:\n`);
    for (const [k, v] of Object.entries(stats.bySeverity)) {
      ctx.stdout.write(`    ${k}: ${v}\n`);
    }
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── config ───────────────────────────────────────────────────────────────────

const TECHNOLOGIES = [
  'auto',
  'seccomp',
  'landlock',
  'gvisor',
  'wasm',
  'sgx',
  'sev',
  'firecracker',
  'agnos',
  'none',
] as const;

async function runConfig(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const action = args[0];

  if (action === 'set') {
    return await runConfigSet(ctx, baseUrl, token, jsonOutput, args.slice(1));
  }

  // Default: show current config + capabilities
  const res = await apiCall(baseUrl, '/api/v1/sandbox/status', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch sandbox status: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }

  const data = res.data as any;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Sandbox Runtime Configuration')}\n\n`);
  ctx.stdout.write(`  Enabled:       ${data?.enabled ? c.green('yes') : c.red('no')}\n`);
  ctx.stdout.write(`  Technology:    ${c.cyan(data?.technology ?? 'unknown')}\n`);
  ctx.stdout.write(`  Active:        ${data?.sandboxType ?? 'NoopSandbox'}\n`);
  ctx.stdout.write(
    `  Cred Proxy:    ${data?.credentialProxyUrl ? c.green(data.credentialProxyUrl) : c.dim('not running')}\n`
  );

  if (data?.capabilities) {
    const caps = data.capabilities;
    ctx.stdout.write(`\n  ${c.bold('Platform Capabilities')}\n\n`);
    ctx.stdout.write(`  Platform:      ${caps.platform}\n`);
    ctx.stdout.write(`  Landlock:      ${caps.landlock ? c.green('yes') : c.dim('no')}\n`);
    ctx.stdout.write(`  Seccomp:       ${caps.seccomp ? c.green('yes') : c.dim('no')}\n`);
    ctx.stdout.write(`  Namespaces:    ${caps.namespaces ? c.green('yes') : c.dim('no')}\n`);
    ctx.stdout.write(`  RLimits:       ${caps.rlimits ? c.green('yes') : c.dim('no')}\n`);
    if (caps.sgx !== undefined) {
      ctx.stdout.write(`  SGX:           ${caps.sgx ? c.green('yes') : c.dim('no')}\n`);
    }
    if (caps.sev !== undefined) {
      ctx.stdout.write(`  SEV-SNP:       ${caps.sev ? c.green('yes') : c.dim('no')}\n`);
    }
    if (caps.firecracker !== undefined) {
      ctx.stdout.write(`  Firecracker:   ${caps.firecracker ? c.green('yes') : c.dim('no')}\n`);
    }
  }

  ctx.stdout.write(`\n  ${c.bold('Available Technologies')}\n\n`);
  for (const tech of TECHNOLOGIES) {
    const active = tech === data?.technology ? ` ${c.green('(active)')}` : '';
    ctx.stdout.write(`  ${c.cyan(tech.padEnd(14))}${active}\n`);
  }

  ctx.stdout.write(
    `\n  Use ${c.cyan('sandbox config set technology <name>')} to switch; the limits are in\n` +
      `  security.sandbox of the config file.\n\n`
  );
  return 0;
}

async function runConfigSet(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const key = args[0];
  const value = args[1];

  // The server changes nothing else at run time.
  if (key !== 'technology' || !value) {
    ctx.stderr.write(
      'Usage: secureyeoman sandbox config set technology <name>\n\n' +
        `Technologies: ${TECHNOLOGIES.join(', ')}\n` +
        'Change the other settings in security.sandbox of the config file and restart the server.\n'
    );
    return 1;
  }
  if (!TECHNOLOGIES.includes(value as (typeof TECHNOLOGIES)[number])) {
    ctx.stderr.write(`Invalid technology: ${value}\nValid values: ${TECHNOLOGIES.join(', ')}\n`);
    return 1;
  }

  const res = await apiCall(baseUrl, '/api/v1/sandbox/config', {
    method: 'PATCH',
    token,
    body: { technology: value },
  });

  if (!res.ok) {
    ctx.stderr.write(`Failed to update sandbox config: ${apiErrorMessage(res)}\n`);
    return 1;
  }

  if (jsonOutput) ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
  // The server accepts a technology that it cannot use, and then has no sandbox.
  const { status } = res.data as { status: { enabled: boolean; sandboxType: string } };
  if (value !== 'none' && status.sandboxType === 'NoopSandbox') {
    const reason = status.enabled
      ? `${value} is not available there`
      : 'security.sandbox.enabled is off in its config file';
    ctx.stderr.write(`The server now runs code without a sandbox: ${reason}.\n`);
    return 1;
  }
  if (jsonOutput) return 0;

  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`  ${c.green('Switched')} to ${value}, active immediately.\n`);
  ctx.stdout.write(
    `  ${c.dim('To keep it after a restart, set security.sandbox.technology in the config file.')}\n`
  );
  return 0;
}
