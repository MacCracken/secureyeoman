/**
 * CLI — pac (policy-as-code) command
 *
 * Subcommands: bundles, show, sync, deploy, deployments, rollback, evaluate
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
  handleLicenseError,
  LONG_TIMEOUT_MS,
} from '../utils.js';

const USAGE = `
Usage: secureyeoman pac <subcommand> [options]

Subcommands:
  bundles                  List policy bundles
  show <bundleId>          Show bundle details
  sync                     Sync bundles from Git repository and deploy them (exit code 1
                           when one of them is not deployed)
  deploy <bundleName>      Deploy a policy bundle
  deployments              List deployments, newest first
  rollback <bundleName> <deploymentId>
                           Deploy the bundle of an earlier deployment again
  evaluate <policyId> [--input JSON]
                           Evaluate a policy, which is an OPA data path (security.mfa/allow)
                           or a CEL expression, against the input

Options:
  --url <url>       Server URL (default: http://127.0.0.1:18789)
  --token <token>   Auth token (default: SECUREYEOMAN_TOKEN)
  --json            Output raw JSON
  -h, --help        Show this help
`;

export const pacCommand: Command = {
  name: 'pac',
  aliases: ['policy-as-code'],
  description: 'Policy-as-code bundle management and evaluation',
  usage: 'secureyeoman pac <subcommand> [options]',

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
        case 'bundles':
          return await runBundles(ctx, baseUrl, token, jsonOutput);
        case 'show':
          return await runShow(ctx, baseUrl, token, jsonOutput, args);
        case 'sync':
          return await runSync(ctx, baseUrl, token, jsonOutput);
        case 'deploy':
          return await runDeploy(ctx, baseUrl, token, jsonOutput, args);
        case 'deployments':
          return await runDeployments(ctx, baseUrl, token, jsonOutput);
        case 'rollback':
          return await runRollback(ctx, baseUrl, token, jsonOutput, args);
        case 'evaluate':
          return await runEvaluate(ctx, baseUrl, token, jsonOutput, args);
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

// ── bundles ─────────────────────────────────────────────────────────────────

async function runBundles(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/policy-as-code/bundles?limit=200', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch bundles: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const { items: bundles = [], total } = res.data as any;
  if (bundles.length === 0) {
    ctx.stdout.write('  No policy bundles found.\n');
    return 0;
  }
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Policy Bundles')} (${formatCount(bundles.length, total)})\n\n`);
  for (const b of bundles) {
    const state = b.valid ? c.green('valid') : c.red('invalid');
    ctx.stdout.write(`  ${c.cyan(b.metadata.name)}  ${b.metadata.version}  ${state}  ${b.id}\n`);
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
  const bundleId = args[0];
  if (!bundleId) {
    ctx.stderr.write('Usage: secureyeoman pac show <bundleId>\n');
    return 1;
  }
  const res = await apiCall(
    baseUrl,
    `/api/v1/policy-as-code/bundles/${encodeURIComponent(bundleId)}`,
    { token }
  );
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch bundle: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const bundle = res.data as any;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Bundle Details')}\n\n`);
  ctx.stdout.write(`  ID:       ${bundle.id}\n`);
  ctx.stdout.write(`  Name:     ${bundle.metadata.name}\n`);
  ctx.stdout.write(`  Version:  ${bundle.metadata.version}\n`);
  ctx.stdout.write(`  Valid:    ${bundle.valid ? c.green('yes') : c.red('no')}\n`);
  for (const error of bundle.validationErrors ?? []) ctx.stdout.write(`    - ${error}\n`);
  ctx.stdout.write(`  Policies: ${bundle.files?.length ?? 0}\n`);
  for (const file of bundle.files ?? []) ctx.stdout.write(`    - ${file.path}\n`);
  ctx.stdout.write('\n');
  return 0;
}

// ── sync ────────────────────────────────────────────────────────────────────

async function runSync(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/policy-as-code/sync', {
    method: 'POST',
    token,
    timeoutMs: LONG_TIMEOUT_MS,
  });
  if (!res.ok) {
    if (handleLicenseError(res, ctx.stderr)) return 1;
    ctx.stderr.write(`Failed to sync bundles: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  const { bundles, deployments } = res.data as any;
  // Counted here: deploymentCount includes those that did not load.
  const deployed = deployments.filter((d: any) => d.status === 'deployed').length;
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
  } else {
    ctx.stdout.write(
      `  Sync complete: ${bundles.length} bundle(s) synced, ${deployed} deployed.\n`
    );
    for (const b of bundles) {
      if (!b.valid)
        ctx.stderr.write(`  Not deployed, because it is invalid: ${b.name} (${b.id})\n`);
    }
    for (const d of deployments) {
      if (d.status !== 'deployed') {
        ctx.stderr.write(
          `  Deployment ${d.id} is ${d.status}: some policies of ${d.bundleName} could not be loaded\n`
        );
      }
    }
  }
  return deployed === bundles.length ? 0 : 1;
}

// ── deploy ──────────────────────────────────────────────────────────────────

async function runDeploy(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const bundleName = args[0];
  if (!bundleName) {
    ctx.stderr.write('Usage: secureyeoman pac deploy <bundleName>\n');
    return 1;
  }
  const res = await apiCall(
    baseUrl,
    `/api/v1/policy-as-code/bundles/${encodeURIComponent(bundleName)}/deploy`,
    { method: 'POST', token, timeoutMs: LONG_TIMEOUT_MS }
  );
  if (!res.ok) {
    ctx.stderr.write(`Failed to deploy bundle: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  const { bundle, deployment } = res.data as any;
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
  } else if (deployment) {
    reportDeployment(ctx, `Deployed ${bundleName}`, deployment);
  } else {
    ctx.stderr.write(`Not deployed, because ${bundleName} is invalid:\n`);
    for (const error of bundle.errors) ctx.stderr.write(`  - ${error}\n`);
  }
  return deployment?.status === 'deployed' ? 0 : 1;
}

/** The server also records a deployment, as "invalid", when it could not load all policies. */
function reportDeployment(ctx: CommandContext, done: string, deployment: any): void {
  if (deployment.status === 'deployed') {
    ctx.stdout.write(`  ${done} (deployment: ${deployment.id})\n`);
  } else {
    ctx.stderr.write(
      `Deployment ${deployment.id} is ${deployment.status}: ${deployment.errorCount} policies could not be loaded\n`
    );
  }
}

// ── deployments ─────────────────────────────────────────────────────────────

async function runDeployments(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean
): Promise<number> {
  const res = await apiCall(baseUrl, '/api/v1/policy-as-code/deployments?limit=200', { token });
  if (!res.ok) {
    ctx.stderr.write(`Failed to fetch deployments: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const deployments = (res.data as any)?.deployments ?? [];
  if (deployments.length === 0) {
    ctx.stdout.write('  No deployments found.\n');
    return 0;
  }
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Deployments')} (${deployments.length})\n\n`);
  for (const d of deployments) {
    ctx.stdout.write(
      `  ${c.cyan(d.id)}  ${d.bundleName} ${d.bundleVersion}  ${d.status}  ${formatTime(d.deployedAt)}\n`
    );
  }
  ctx.stdout.write('\n');
  return 0;
}

// ── rollback ────────────────────────────────────────────────────────────────

async function runRollback(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const [bundleName, targetDeploymentId] = args;
  if (!bundleName || !targetDeploymentId) {
    ctx.stderr.write(
      'Usage: secureyeoman pac rollback <bundleName> <deploymentId>\n' +
        '"secureyeoman pac deployments" lists the deployments.\n'
    );
    return 1;
  }
  const res = await apiCall(baseUrl, '/api/v1/policy-as-code/rollback', {
    method: 'POST',
    token,
    body: { bundleName, targetDeploymentId },
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to rollback deployment: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  const { deployment } = res.data as any;
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
  } else {
    reportDeployment(ctx, `Rolled back to ${targetDeploymentId}`, deployment);
  }
  return deployment.status === 'deployed' ? 0 : 1;
}

// ── evaluate ────────────────────────────────────────────────────────────────

async function runEvaluate(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  jsonOutput: boolean,
  args: string[]
): Promise<number> {
  const inputResult = extractFlag(args, 'input', 'i');
  const inputStr = inputResult.value;
  const policyId = inputResult.rest[0];
  if (!policyId) {
    ctx.stderr.write('Usage: secureyeoman pac evaluate <policyId> [--input JSON]\n');
    return 1;
  }
  let input: unknown = {};
  if (inputStr) {
    try {
      input = JSON.parse(inputStr);
    } catch {
      ctx.stderr.write('Invalid JSON for --input\n');
      return 1;
    }
  }

  const res = await apiCall(baseUrl, '/api/v1/policy-as-code/evaluate', {
    method: 'POST',
    token,
    body: { policyId, input },
  });
  if (!res.ok) {
    ctx.stderr.write(`Failed to evaluate policy: ${apiErrorMessage(res)}\n`);
    return 1;
  }
  if (jsonOutput) {
    ctx.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return 0;
  }
  const data = res.data as any;
  const c = colorContext(ctx.stdout);
  ctx.stdout.write(`\n  ${c.bold('Policy Evaluation')}\n\n`);
  ctx.stdout.write(`  Verdict:      ${data.allowed ? c.green('allow') : c.red('deny')}\n`);
  ctx.stdout.write(`  Reason:       ${data.reason}\n`);
  ctx.stdout.write(`  Enforcement:  ${data.enforcement}\n`);
  ctx.stdout.write(`  Engine:       ${data.engine}\n`);
  ctx.stdout.write('\n');
  return 0;
}
