/**
 * Init Command — Interactive onboarding for SecureYeoman.
 *
 * Without a server it writes what `secureyeoman start` reads from the current
 * directory: .env with the secrets, secureyeoman.yaml with the rest. With a
 * running server and a token it sets up that server through its API, in the
 * steps of the dashboard OnboardingWizard.
 */

import { createInterface, type Interface } from 'node:readline';
import { chmodSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { stringify } from 'yaml';
import type { Command, CommandContext } from '../router.js';
import {
  extractFlag,
  extractBoolFlag,
  extractCommonFlags,
  generateSecretKey,
  prompt,
  promptChoice,
  apiCall,
  apiErrorMessage,
} from '../utils.js';
import { PROVIDER_KEY_ENV } from '../../ai/cost-calculator.js';
import { VaultBackend } from '../../security/vault-backend.js';

const ENV_FILE = '.env';
const CONFIG_FILE = 'secureyeoman.yaml';
const ADMIN_PASSWORD = 'SECUREYEOMAN_ADMIN_PASSWORD';

// ─── Provider defaults ────────────────────────────────────────────────────────

const PROVIDERS = ['anthropic', 'openai', 'gemini', 'ollama', 'deepseek', 'mistral'] as const;
type Provider = (typeof PROVIDERS)[number];

const DEFAULT_MODELS: Record<Provider, string> = {
  anthropic: 'claude-sonnet-4-6',
  openai: 'gpt-4o',
  gemini: 'gemini-2.0-flash',
  ollama: 'llama3.2',
  deepseek: 'deepseek-chat',
  mistral: 'mistral-large-latest',
};

// ─── Answers ──────────────────────────────────────────────────────────────────

interface Personality {
  agentName: string;
  description: string;
  traits: { formality: string; humor: string; verbosity: string };
}

interface ModelAnswer {
  provider: Provider;
  model: string;
  /** Ollama only. */
  baseUrl?: string;
  /** The variable the server reads the key of this provider from; Ollama has none. */
  apiKeyEnv?: string;
  apiKey?: string;
}

const DEFAULT_POLICY = {
  allowCodeEditor: true,
  allowAdvancedEditor: false,
  allowIntentEditor: true,
  allowNetworkTools: false,
};
type Policy = typeof DEFAULT_POLICY;

// ─── Command ──────────────────────────────────────────────────────────────────

export const initCommand: Command = {
  name: 'init',
  description: 'Interactive onboarding wizard',
  usage: 'secureyeoman init [--url URL] [--token TOKEN] [--non-interactive] [--env-only] [--vault]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    // --help
    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value) {
      ctx.stdout.write(`
Usage: ${this.usage}

Set up SecureYeoman interactively.

Without a running server, writes the two files that 'secureyeoman start' reads
from the current directory:
  .env                 Admin password, provider API key, database access
  secureyeoman.yaml    AI model, security policy, port

With a running server and a token, sets up that server instead:
  personality, AI model and its API key, security policy, API key for programs

Options:
      --url <url>         Server URL for API calls (default: http://127.0.0.1:18789)
      --token <token>     Admin token for the server at --url
      --non-interactive   Use all defaults without prompting
      --env-only          Write .env only, even when a server is running
      --vault             Push generated keys to Vault/OpenBao instead of .env
      --vault-addr <url>  Vault address (default: VAULT_ADDR or http://127.0.0.1:8200)
      --vault-token <tok> Vault token (default: VAULT_TOKEN env var)
      --vault-mount <m>   KV v2 mount path (default: secret)
      --vault-prefix <p>  Key prefix in Vault (default: secureyeoman/)
  -h, --help              Show this help

Environment:
  SECUREYEOMAN_TOKEN, VAULT_TOKEN   Used without --token and --vault-token. Other
                                    users can read a flag in the process list.
\n`);
      return 0;
    }
    argv = helpResult.rest;

    const { baseUrl, token, rest: argvAfterFlags } = extractCommonFlags(argv);
    argv = argvAfterFlags;
    const nonInteractive = extractBoolFlag(argv, 'non-interactive');
    argv = nonInteractive.rest;
    const envOnly = extractBoolFlag(argv, 'env-only');
    argv = envOnly.rest;
    const useVault = extractBoolFlag(argv, 'vault');
    argv = useVault.rest;
    const vaultAddrFlag = extractFlag(argv, 'vault-addr');
    argv = vaultAddrFlag.rest;
    const vaultTokenFlag = extractFlag(argv, 'vault-token');
    argv = vaultTokenFlag.rest;
    const vaultMountFlag = extractFlag(argv, 'vault-mount');
    argv = vaultMountFlag.rest;
    const vaultPrefixFlag = extractFlag(argv, 'vault-prefix');

    const vaultToken = vaultTokenFlag.value ?? process.env.VAULT_TOKEN;
    if (useVault.value && !vaultToken) {
      ctx.stderr.write('Error: --vault requires a token. Set VAULT_TOKEN or pass --vault-token.\n');
      return 1;
    }

    ctx.stdout.write(`
  ╔════════════════════════════════════════════════╗
  ║         SecureYeoman Setup Wizard              ║
  ║  Configure your AI agent in under 2 minutes.  ║
  ╚════════════════════════════════════════════════╝
\n`);

    let live = false;
    if (!envOnly.value && !useVault.value) {
      const running = await isRunning(baseUrl);
      live = running && token !== undefined;
      if (live) {
        ctx.stdout.write(`  Setting up the server at ${baseUrl}\n`);
      } else if (running) {
        ctx.stdout.write(
          `  There is a server at ${baseUrl}. To set it up, pass --token or set SECUREYEOMAN_TOKEN.\n` +
            '  Without a token, this writes config files instead.\n'
        );
      } else {
        ctx.stdout.write(`  No server at ${baseUrl} — writing config files instead.\n`);
      }
    }

    // The answers would have nowhere to go.
    if (!live && !envOnly.value && existsSync(CONFIG_FILE)) {
      ctx.stderr.write(
        `${CONFIG_FILE} already exists. Edit it, or move it away and run init again.\n` +
          `With --env-only, init writes ${ENV_FILE} and leaves ${CONFIG_FILE} alone.\n`
      );
      return 1;
    }

    const wizard = nonInteractive.value ? null : createWizard(ctx);
    try {
      if (live) {
        return await setUpServer(ctx, baseUrl, token, wizard);
      }
      return await writeFiles(ctx, wizard, {
        envOnly: envOnly.value,
        vault: useVault.value
          ? {
              address: vaultAddrFlag.value ?? process.env.VAULT_ADDR ?? 'http://127.0.0.1:8200',
              mount: vaultMountFlag.value ?? 'secret',
              prefix: vaultPrefixFlag.value ?? 'secureyeoman/',
              token: vaultToken!,
            }
          : undefined,
      });
    } catch (err) {
      ctx.stderr.write(`\n${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      wizard?.close();
    }
  },
};

/** /health answers 503 when a check fails, but the server is there all the same. */
async function isRunning(baseUrl: string): Promise<boolean> {
  try {
    const health = await apiCall(baseUrl, '/health');
    return health.ok || health.status === 503;
  } catch {
    return false;
  }
}

// ─── Questions ────────────────────────────────────────────────────────────────

type Wizard = ReturnType<typeof createWizard>;

function createWizard(ctx: CommandContext) {
  const rl: Interface = createInterface({ input: process.stdin, output: process.stdout });
  // A question that is open when the input ends is never answered.
  const inputEnded = new Promise<never>((_resolve, reject) => {
    rl.once('close', () => {
      reject(
        new Error(
          'Setup cancelled: the input ended, nothing more was changed. Use --non-interactive without a terminal.'
        )
      );
    });
  });
  inputEnded.catch(() => undefined);

  const ask = (question: string, defaultValue = ''): Promise<string> =>
    Promise.race([prompt(rl, `  ${question}`, defaultValue), inputEnded]);

  return {
    ask,
    choose: (question: string, choices: string[], defaultIndex: number): Promise<string> =>
      Promise.race([promptChoice(rl, `  ${question}`, choices, defaultIndex), inputEnded]),
    async confirm(question: string, defaultValue: boolean): Promise<boolean> {
      const answer = await ask(`${question} (y/n)`, defaultValue ? 'y' : 'n');
      return ['y', 'yes', '1'].includes(answer.toLowerCase());
    },
    step: (label: string): void => {
      ctx.stdout.write(`\n  ── ${label}\n`);
    },
    close: (): void => {
      rl.close();
    },
  };
}

async function askPersonality(wizard: Wizard | null): Promise<Personality> {
  const personality: Personality = {
    agentName: 'FRIDAY',
    description: 'Friendly, Reliable, Intelligent Digital Assistant Yielding results',
    traits: { formality: 'balanced', humor: 'subtle', verbosity: 'balanced' },
  };
  if (!wizard) return personality;

  wizard.step('Personality — Meet your agent');
  return {
    agentName: (await wizard.ask('Agent name', personality.agentName)).slice(0, 50),
    description: await wizard.ask('Description', personality.description),
    traits: {
      formality: await wizard.choose('Formality level?', ['casual', 'balanced', 'formal'], 1),
      humor: await wizard.choose('Humor style?', ['none', 'subtle', 'witty'], 1),
      verbosity: await wizard.choose('Verbosity?', ['concise', 'balanced', 'detailed'], 1),
    },
  };
}

async function askModel(wizard: Wizard | null): Promise<ModelAnswer> {
  let provider: Provider = 'anthropic';
  let model = DEFAULT_MODELS[provider];
  if (wizard) {
    wizard.step('Model — Default model');
    provider = (await wizard.choose('AI provider?', [...PROVIDERS], 0)) as Provider;
    model = await wizard.ask('Model name', DEFAULT_MODELS[provider]);
  }
  if (provider === 'ollama') {
    const baseUrl = await wizard?.ask('Ollama base URL', 'http://localhost:11434');
    return { provider, model, baseUrl };
  }
  return {
    provider,
    model,
    apiKeyEnv: PROVIDER_KEY_ENV[provider] ?? undefined,
    apiKey: await wizard?.ask(`${provider} API key (leave blank to skip)`),
  };
}

async function askPolicy(wizard: Wizard | null): Promise<Policy> {
  const policy = { ...DEFAULT_POLICY };
  if (!wizard) return policy;

  wizard.step('Security — Security policy');
  policy.allowCodeEditor = await wizard.confirm('Allow Code Editor?', policy.allowCodeEditor);
  policy.allowAdvancedEditor = await wizard.confirm(
    'Allow Advanced Editor?',
    policy.allowAdvancedEditor
  );
  policy.allowIntentEditor = await wizard.confirm('Allow Intent Editor?', policy.allowIntentEditor);
  policy.allowNetworkTools = await wizard.confirm('Allow Network Tools?', policy.allowNetworkTools);
  return policy;
}

async function askDatabaseUrl(ctx: CommandContext, wizard: Wizard): Promise<string> {
  for (;;) {
    const url = parseDatabaseUrl(
      await wizard.ask('PostgreSQL URL', 'postgresql://secureyeoman@localhost:5432/secureyeoman')
    );
    if (url) {
      url.password ||= encodeURIComponent(await wizard.ask('PostgreSQL password'));
      return url.href;
    }
    ctx.stdout.write(
      '  Expected postgresql://<user>:<password>@<host>:<port>/<database>\n' +
        '  Special characters in the password must be percent-encoded, or leave it out to be asked for it.\n'
    );
  }
}

/** The server ends its start with an error for a DATABASE_URL that this refuses. */
function parseDatabaseUrl(text: string): URL | null {
  try {
    const url = new URL(text);
    decodeURIComponent(url.username + url.password + url.pathname);
    return /^postgres(ql)?:$/.test(url.protocol) && url.hostname ? url : null;
  } catch {
    return null;
  }
}

// ─── A running server ─────────────────────────────────────────────────────────

async function setUpServer(
  ctx: CommandContext,
  baseUrl: string,
  token: string | undefined,
  wizard: Wizard | null
): Promise<number> {
  let failed = false;
  /** Report the outcome of one call; the steps after it do not depend on it. */
  const send = async (
    what: string,
    method: string,
    path: string,
    body: unknown
  ): Promise<unknown> => {
    let problem: string;
    try {
      const result = await apiCall(baseUrl, path, { method, body, token });
      if (result.ok) {
        ctx.stdout.write(`  ${what}: done\n`);
        return result.data;
      }
      problem = apiErrorMessage(result);
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
    failed = true;
    ctx.stderr.write(`  ${what} failed: ${problem}\n`);
    return undefined;
  };

  const personality = await askPersonality(wizard);

  const model = await askModel(wizard);
  if (model.apiKeyEnv && model.apiKey) {
    await send(`API key ${model.apiKeyEnv}`, 'PUT', `/api/v1/secrets/${model.apiKeyEnv}`, {
      value: model.apiKey,
    });
  }

  if (wizard) {
    const policy = await askPolicy(wizard);
    if (await wizard.confirm('Apply these settings?', true)) {
      await send('Security policy', 'PATCH', '/api/v1/security/policy', policy);
    }

    wizard.step('API Keys — Access for programs');
    if (await wizard.confirm('Create an API key?', false)) {
      const created = (await send('API key', 'POST', '/api/v1/auth/api-keys', {
        name: await wizard.ask('Key name', `${personality.agentName}-cli`),
        role: await wizard.choose('Role?', ['viewer', 'operator', 'admin'], 1),
      })) as { key?: string } | undefined;
      if (created?.key) {
        ctx.stdout.write(`  Save this key, it is shown once:\n    ${created.key}\n`);
      }
    }
  }

  await send(`Agent "${personality.agentName}"`, 'POST', '/api/v1/soul/onboarding/complete', {
    agentName: personality.agentName,
    name: `${personality.agentName} Default`,
    description: personality.description,
    traits: personality.traits,
    ...(wizard && { defaultModel: { provider: model.provider, model: model.model } }),
  });

  if (failed) {
    ctx.stderr.write('\n  Setup is incomplete, see the errors above.\n');
    return 1;
  }
  ctx.stdout.write('\n  Setup complete!\n\n');
  return 0;
}

// ─── Config files ─────────────────────────────────────────────────────────────

interface VaultTarget {
  address: string;
  mount: string;
  prefix: string;
  token: string;
}

async function writeFiles(
  ctx: CommandContext,
  wizard: Wizard | null,
  options: { envOnly: boolean; vault?: VaultTarget }
): Promise<number> {
  const model = await askModel(wizard);
  const policy = options.envOnly ? DEFAULT_POLICY : await askPolicy(wizard);

  let port = 18789;
  let databaseUrl: string | undefined;
  if (wizard) {
    wizard.step('Server');
    const portAnswer = parseInt(await wizard.ask('Gateway port', String(port)), 10);
    port = Math.max(1024, Math.min(65535, portAnswer || port));
    databaseUrl = await askDatabaseUrl(ctx, wizard);
  }

  // Secrets go to .env or Vault, the rest to .env only without a YAML file.
  const settings: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  const generated: Record<string, string> = {};
  if (databaseUrl) secrets.DATABASE_URL = databaseUrl;
  if (model.apiKeyEnv && model.apiKey) secrets[model.apiKeyEnv] = model.apiKey;
  if (options.envOnly) {
    settings.SECUREYEOMAN_PROVIDER = model.provider;
    settings.SECUREYEOMAN_MODEL = model.model;
    if (model.baseUrl) settings.SECUREYEOMAN_BASE_URL = model.baseUrl;
    settings.SECUREYEOMAN_PORT = String(port);
  }

  // The secrets in the database are encrypted with the admin password: a new one
  // would lock an existing installation out of them.
  if (process.env[ADMIN_PASSWORD] || parseEnv(readEnvFile())[ADMIN_PASSWORD]) {
    ctx.stdout.write(`\n  ${ADMIN_PASSWORD} is already set and stays as it is.\n`);
  } else if (!wizard || (await wizard.confirm('Generate an admin password?', true))) {
    generated[ADMIN_PASSWORD] = generateSecretKey(16);
  }

  if (options.vault) {
    for (const name of [
      'SECUREYEOMAN_SIGNING_KEY',
      'SECUREYEOMAN_TOKEN_SECRET',
      'SECUREYEOMAN_ENCRYPTION_KEY',
      'SECUREYEOMAN_WEBHOOK_SECRET',
    ]) {
      generated[name] = generateSecretKey(32);
    }
    if (!(await pushToVault(ctx, options.vault, secrets, generated))) return 1;
    ctx.stdout.write(
      '\n  The server does not fetch these from Vault: it reads them from its environment when\n' +
        '  it starts. Inject them under the same names, for example with Vault Agent.\n'
    );
    printSettings(ctx, settings);
  } else if (!wizard || (await wizard.confirm(`Write ${ENV_FILE} file?`, true))) {
    const values = { ...settings, ...secrets, ...generated };
    updateEnvFile(values);
    ctx.stdout.write(`\n  Written to ${ENV_FILE}, readable only by you:\n`);
    for (const name of Object.keys(values)) ctx.stdout.write(`    ${name}\n`);
  } else {
    printSettings(ctx, { ...settings, ...secrets, ...generated });
  }

  if (!options.envOnly) {
    const config = {
      model: {
        provider: model.provider,
        model: model.model,
        ...(model.apiKeyEnv && { apiKeyEnv: model.apiKeyEnv }),
        ...(model.baseUrl && { baseUrl: model.baseUrl }),
      },
      gateway: { port },
      security: policy,
    };
    writeFileSync(
      CONFIG_FILE,
      `# SecureYeoman Configuration — generated by \`secureyeoman init\` on ${new Date().toISOString()}\n` +
        stringify(config),
      'utf-8'
    );
    ctx.stdout.write(`\n  Config written to ${CONFIG_FILE}\n`);
  } else if (model.apiKeyEnv && model.apiKeyEnv !== 'ANTHROPIC_API_KEY') {
    // No variable exists for this one.
    ctx.stdout.write(`\n  Add to ${CONFIG_FILE}: model.apiKeyEnv: ${model.apiKeyEnv}\n`);
  }

  if (!databaseUrl) {
    ctx.stdout.write(
      '\n  The server needs PostgreSQL. Without DATABASE_URL it looks for the database and user\n' +
        '  "secureyeoman" on localhost:5432, with the password in POSTGRES_PASSWORD.\n'
    );
  }
  printNextSteps(ctx, port);
  return 0;
}

/** `export NAME=value`: the part before the name, and the name. */
const ENV_LINE = /^(\s*(?:export\s+)?)(\w+)\s*=/;

function readEnvFile(): string {
  return existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf-8') : '';
}

/** Set variables in .env: replace the lines that have them, append the others, keep the rest. */
function updateEnvFile(values: Record<string, string>): void {
  const lines = readEnvFile().trimEnd().split('\n');
  const missing = { ...values };
  const updated = lines.map((line) => {
    const [, prefix, name] = ENV_LINE.exec(line) ?? [];
    if (name === undefined || !(name in values)) return line;
    delete missing[name];
    return `${prefix ?? ''}${name}=${quoteEnvValue(values[name]!)}`;
  });
  for (const [name, value] of Object.entries(missing)) {
    updated.push(`${name}=${quoteEnvValue(value)}`);
  }
  // `mode` only applies to a file that writeFileSync creates.
  if (existsSync(ENV_FILE)) chmodSync(ENV_FILE, 0o600);
  writeFileSync(ENV_FILE, updated.join('\n').trimStart() + '\n', { mode: 0o600 });
}

/**
 * `#` starts a comment. Bun, which loads .env for the released binary, puts the value
 * of a variable in place of `$NAME` in quotes too; Node would keep the backslash.
 */
function quoteEnvValue(value: string): string {
  if (/^[\w@%+=:,./-]*$/.test(value)) return value;
  const quote = ["'", '"', '`'].find((q) => !value.includes(q)) ?? "'";
  return `${quote}${'Bun' in globalThis ? value.replaceAll('$', '\\$') : value}${quote}`;
}

function printSettings(ctx: CommandContext, settings: Record<string, string>): void {
  if (Object.keys(settings).length === 0) return;
  ctx.stdout.write(
    '\n  Set these in the environment of the server, they are stored nowhere else:\n'
  );
  for (const [name, value] of Object.entries(settings)) {
    ctx.stdout.write(`    ${name}=${value}\n`);
  }
}

/** Store the secrets, and the generated ones where Vault has none: the data depends on the old ones. */
async function pushToVault(
  ctx: CommandContext,
  target: VaultTarget,
  secrets: Record<string, string>,
  generated: Record<string, string>
): Promise<boolean> {
  ctx.stdout.write(`\n  Pushing keys to Vault at ${target.address} (mount: ${target.mount})...\n`);
  const vault = new VaultBackend({
    address: target.address,
    mount: target.mount,
    token: target.token,
  });
  let ok = true;
  for (const [name, value] of Object.entries({ ...secrets, ...generated })) {
    const key = `${target.prefix}${name}`;
    try {
      if (name in generated && (await vault.has(key))) {
        ctx.stdout.write(`    - ${key} is already set and stays as it is\n`);
        continue;
      }
      await vault.set(key, value);
      ctx.stdout.write(`    ✓ ${key}\n`);
    } catch (err) {
      ctx.stderr.write(`    ✗ ${key}: ${err instanceof Error ? err.message : String(err)}\n`);
      ok = false;
    }
  }
  if (!ok) ctx.stderr.write('\n  Some keys failed to store — check Vault connectivity.\n');
  return ok;
}

function printNextSteps(ctx: CommandContext, port: number): void {
  const url = `http://127.0.0.1:${String(port)}`;
  const findIt =
    port === 18789
      ? ''
      : `    export SECUREYEOMAN_URL=${url}   — where the other commands find it\n`;
  ctx.stdout.write(`
  Next steps, in this directory (the server reads ${ENV_FILE} and ${CONFIG_FILE} from where it starts):
    secureyeoman start                   — start the gateway server
${findIt}    secureyeoman health                  — verify the server is healthy
    ${url}               — the dashboard, to sign in as admin and name your agent
\n`);
}
