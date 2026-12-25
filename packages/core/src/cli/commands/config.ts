/**
 * Config Command — Unified config management.
 *
 * Subcommands:
 *   (none)     Show current config values
 *   validate   Run a full pre-startup validation check (config + secrets)
 *   get        Show runtime admin settings (requires running server)
 *   set        Update a runtime admin setting (requires running server)
 */

import type { Command, CommandContext } from '../router.js';
import {
  extractFlag,
  extractBoolFlag,
  extractCommonFlags,
  colorContext,
  apiCall,
  apiErrorMessage,
} from '../utils.js';
import { loadConfig, validateSecrets } from '../../config/loader.js';
import { errorToString } from '../../utils/errors.js';

const KNOWN_SETTINGS = ['external_url', 'oauth_redirect_base_url'] as const;

const USAGE = `
Usage: secureyeoman config [subcommand] [options]

Subcommands:
  (none)      Show current configuration values
  validate    Run pre-startup validation check (config structure + secrets)
  get         Show runtime admin settings (requires running server)
  set <k> <v> Update a runtime admin setting (requires running server)
              Keys: ${KNOWN_SETTINGS.join(', ')}

Options:
  -c, --config <path>    Config file path (YAML)
      --check-secrets    Validate required environment variables (default command only)
      --json             Output result as JSON
      --url <url>        Server URL for get/set (default: http://127.0.0.1:18789)
      --token <token>    Auth token for get/set
  -h, --help             Show this help
`;

export const configCommand: Command = {
  name: 'config',
  aliases: ['cfg'],
  description: 'Validate configuration and manage settings',
  usage: 'secureyeoman config [validate|get|set] [options]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value) {
      ctx.stdout.write(USAGE + '\n');
      return 0;
    }
    argv = helpResult.rest;

    const { json, rest, ...server } = extractCommonFlags(argv);
    const configPathResult = extractFlag(rest, 'config', 'c');
    const configPath = configPathResult.value;
    const checkSecretsResult = extractBoolFlag(configPathResult.rest, 'check-secrets');
    const [sub, ...args] = checkSecretsResult.rest;

    switch (sub) {
      case undefined:
        return showConfig(ctx, configPath, checkSecretsResult.value, json);
      case 'validate':
        return runValidate(ctx, configPath, json);
      case 'get':
        return runSettingsGet(ctx, server, json);
      case 'set':
        return runSettingsSet(ctx, server, json, args);
      default:
        ctx.stderr.write(`Unknown subcommand: ${sub}\n${USAGE}\n`);
        return 1;
    }
  },
};

function showConfig(
  ctx: CommandContext,
  configPath: string | undefined,
  checkSecrets: boolean,
  json: boolean
): number {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig({ configPath });
  } catch (err) {
    ctx.stderr.write(`Configuration error:\n${errorToString(err)}\n`);
    return 1;
  }

  const { core, gateway, model, logging, security } = config;
  if (json) {
    const shown = {
      environment: core.environment,
      gateway: { host: gateway.host, port: gateway.port },
      provider: model.provider,
      model: model.model,
      dataDir: core.dataDir,
      workspace: core.workspace,
      logLevel: logging.level,
      sandbox: security.sandbox.enabled,
      encryption: security.encryption.enabled,
    };
    ctx.stdout.write(JSON.stringify(shown, null, 2) + '\n');
  } else {
    ctx.stdout.write(`Configuration valid.\n\n`);
    ctx.stdout.write(`  Environment:  ${core.environment}\n`);
    ctx.stdout.write(`  Gateway:      ${gateway.host}:${String(gateway.port)}\n`);
    ctx.stdout.write(`  Provider:     ${model.provider}\n`);
    ctx.stdout.write(`  Model:        ${model.model}\n`);
    ctx.stdout.write(`  Data dir:     ${core.dataDir}\n`);
    ctx.stdout.write(`  Workspace:    ${core.workspace}\n`);
    ctx.stdout.write(`  Log level:    ${logging.level}\n`);
    ctx.stdout.write(`  Sandbox:      ${security.sandbox.enabled ? 'enabled' : 'disabled'}\n`);
    ctx.stdout.write(`  Encryption:   ${security.encryption.enabled ? 'enabled' : 'disabled'}\n`);
    ctx.stdout.write('\n');
  }

  if (checkSecrets) {
    try {
      validateSecrets(config);
      if (!json) ctx.stdout.write('All required secrets are set.\n');
    } catch (err) {
      ctx.stderr.write(`${errorToString(err)}\n`);
      return 1;
    }
  }
  return 0;
}

/** Check what a start needs: the structure of the config and all required secrets. */
function runValidate(ctx: CommandContext, configPath: string | undefined, json: boolean): number {
  const c = colorContext(ctx.stdout);
  const checks: { name: string; passed: boolean; error?: string }[] = [];
  let config: ReturnType<typeof loadConfig> | undefined;

  // Check 1: Config structure
  try {
    config = loadConfig({ configPath });
    checks.push({ name: 'config_structure', passed: true });
  } catch (err) {
    checks.push({
      name: 'config_structure',
      passed: false,
      error: errorToString(err),
    });
  }

  // Check 2: Required secrets (only if config loaded)
  if (config) {
    try {
      validateSecrets(config);
      checks.push({ name: 'required_secrets', passed: true });
    } catch (err) {
      checks.push({
        name: 'required_secrets',
        passed: false,
        error: errorToString(err),
      });
    }
  } else {
    checks.push({
      name: 'required_secrets',
      passed: false,
      error: 'Skipped — config failed to load',
    });
  }

  const allPassed = checks.every((c) => c.passed);

  if (json) {
    ctx.stdout.write(JSON.stringify({ valid: allPassed, checks }, null, 2) + '\n');
    return allPassed ? 0 : 1;
  }

  ctx.stdout.write('\nSecureYeoman Configuration Validation\n');
  ctx.stdout.write('─'.repeat(40) + '\n\n');

  for (const check of checks) {
    const mark = check.passed ? c.green('✓') : c.red('✗');
    const label = check.name.replace(/_/g, ' ');
    ctx.stdout.write(`  ${mark}  ${label}\n`);
    if (!check.passed && check.error) {
      ctx.stdout.write(`       ${c.dim(check.error)}\n`);
    }
  }

  ctx.stdout.write('\n');
  if (allPassed) {
    ctx.stdout.write(c.green('Result: PASS') + ' — ready to start\n\n');
  } else {
    ctx.stdout.write(c.red('Result: FAIL') + ' — fix the issues above before starting\n\n');
  }

  return allPassed ? 0 : 1;
}

// ---------------------------------------------------------------------------
// Runtime settings subcommands (get / set) — require a running server
// ---------------------------------------------------------------------------

interface Server {
  baseUrl: string;
  token: string | undefined;
}

async function runSettingsGet(
  ctx: CommandContext,
  { baseUrl, token }: Server,
  jsonOutput: boolean
): Promise<number> {
  try {
    const result = await apiCall(baseUrl, '/api/v1/admin/settings', { token });
    if (!result.ok) {
      ctx.stderr.write(`Failed to get settings: ${apiErrorMessage(result)}\n`);
      return 1;
    }

    const data = (result.data as { settings: Record<string, string | null> }).settings;

    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(data, null, 2) + '\n');
      return 0;
    }

    for (const key of KNOWN_SETTINGS) {
      const val = data[key];
      ctx.stdout.write(`${key.padEnd(30)} ${val ?? '(not set)'}\n`);
    }
    return 0;
  } catch (err) {
    ctx.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

async function runSettingsSet(
  ctx: CommandContext,
  { baseUrl, token }: Server,
  jsonOutput: boolean,
  [key, ...valueParts]: string[]
): Promise<number> {
  if (!key || valueParts.length === 0) {
    ctx.stderr.write('Usage: secureyeoman config set <key> <value>\n');
    ctx.stderr.write(`Valid keys: ${KNOWN_SETTINGS.join(', ')}\n`);
    return 1;
  }

  if (!(KNOWN_SETTINGS as readonly string[]).includes(key)) {
    ctx.stderr.write(`Unknown setting: ${key}\n`);
    ctx.stderr.write(`Valid keys: ${KNOWN_SETTINGS.join(', ')}\n`);
    return 1;
  }

  const value = valueParts.join(' ');
  const body = { [key]: value === '""' || value === '' ? null : value };

  try {
    const result = await apiCall(baseUrl, '/api/v1/admin/settings', {
      method: 'PATCH',
      body,
      token,
    });

    if (!result.ok) {
      ctx.stderr.write(`Failed to update setting: ${apiErrorMessage(result)}\n`);
      return 1;
    }

    if (jsonOutput) {
      ctx.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
      return 0;
    }

    const display = value === '""' || value === '' ? '(cleared)' : value;
    ctx.stdout.write(`${key} set to ${display}\n`);
    return 0;
  } catch (err) {
    ctx.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
