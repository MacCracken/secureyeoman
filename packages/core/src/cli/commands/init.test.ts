import {
  existsSync,
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { parseEnv } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockVaultHas, mockVaultSet, terminal } = vi.hoisted(() => ({
  mockVaultHas: vi.fn(),
  mockVaultSet: vi.fn(),
  terminal: {} as { input: NodeJS.ReadableStream; output: NodeJS.WritableStream },
}));

vi.mock('../../security/vault-backend.js', () => ({
  VaultBackend: class {
    has = mockVaultHas;
    set = mockVaultSet;
  },
}));

vi.mock('node:readline', async (importOriginal) => {
  const readline = await importOriginal<typeof import('node:readline')>();
  return { ...readline, createInterface: () => readline.createInterface(terminal) };
});

import { loadConfig } from '../../config/loader.js';
import { closePool, initPoolFromConfig } from '../../storage/pg-pool.js';
import { gatewayError, runCommand, type Answer } from '../__tests__/run-command.js';
import { initCommand } from './init.js';

/** Answer each question that contains a key of `answers`; the others keep their default. */
function answer(answers: Record<string, string | string[]>, endAt?: string): string[] {
  const input = new PassThrough();
  const output = new PassThrough();
  const questions: string[] = [];
  Object.assign(terminal, { input, output });
  output.on('data', (chunk: Buffer) => {
    const question = chunk.toString();
    if (!question.endsWith(': ')) return;
    questions.push(question);
    if (endAt && question.includes(endAt)) {
      input.end();
      return;
    }
    const key = Object.keys(answers).find((k) => question.includes(k));
    const value = key === undefined ? '' : answers[key]!;
    input.write(`${typeof value === 'string' ? value : (value.shift() ?? '')}\n`);
  });
  return questions;
}

const noServer: Answer = () => {
  throw new TypeError('fetch failed');
};

const init = (argv: string[], server = noServer) => runCommand(initCommand, argv, server);

const env = (): string => readFileSync('.env', 'utf-8');

describe('init command', () => {
  const startDir = process.cwd();
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sy-init-'));
    process.chdir(dir);
    vi.clearAllMocks();
    mockVaultSet.mockResolvedValue(undefined);
    mockVaultHas.mockResolvedValue(false);
    for (const name of [
      'DATABASE_URL',
      'POSTGRES_PASSWORD',
      'SECUREYEOMAN_ADMIN_PASSWORD',
      'SECUREYEOMAN_TOKEN',
      'SECUREYEOMAN_URL',
      'VAULT_ADDR',
      'VAULT_TOKEN',
    ]) {
      vi.stubEnv(name, undefined);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.chdir(startDir);
    rmSync(dir, { recursive: true, force: true });
  });

  it('documents every option', async () => {
    const { code, out } = await init(['--help']);
    expect(code).toBe(0);
    for (const flag of ['--url', '--token', '--non-interactive', '--env-only', '--vault-token']) {
      expect(out).toContain(flag);
    }
  });

  describe('config files', () => {
    it('writes a configuration that start accepts, with the defaults', async () => {
      const { code } = await init(['--non-interactive']);
      expect(code).toBe(0);
      const config = loadConfig({ configPath: 'secureyeoman.yaml' });
      expect(config.model).toMatchObject({ provider: 'anthropic', apiKeyEnv: 'ANTHROPIC_API_KEY' });
      expect(config.gateway.port).toBe(18789);
      expect(config.security).toMatchObject({
        allowCodeEditor: true,
        allowIntentEditor: true,
        allowAdvancedEditor: false,
        allowNetworkTools: false,
      });
    });

    it('writes only settings that the configuration has', async () => {
      await init(['--non-interactive']);
      const yaml = readFileSync('secureyeoman.yaml', 'utf-8');
      for (const unknown of ['storage', 'soul', 'allowFileSystemAccess']) {
        expect(yaml).not.toContain(unknown);
      }
    });

    it('writes the database URL that the server connects with', async () => {
      // The URL wins over the parts, which stay for whoever put them there.
      writeFileSync('.env', 'DATABASE_URL=postgresql://old@old/old\nDATABASE_HOST=old\n');
      answer({
        'PostgreSQL URL': 'postgresql://yeo@db.internal:6543/agents?sslmode=require',
        'PostgreSQL password': "p@s:s/w%41 #$HOME'x",
      });
      expect((await init([])).code).toBe(0);
      expect(env().match(/DATABASE_URL/g)).toHaveLength(1);
      vi.stubEnv('DATABASE_URL', parseEnv(env()).DATABASE_URL);
      // The pool connects with its first query only.
      const pool = initPoolFromConfig(
        loadConfig({ configPath: 'secureyeoman.yaml' }).core.database
      );
      await closePool();
      expect(pool.options).toMatchObject({
        host: 'db.internal',
        port: 6543,
        database: 'agents',
        user: 'yeo',
        password: "p@s:s/w%41 #$HOME'x",
        ssl: { rejectUnauthorized: true },
      });
    });

    it('asks again for a database URL that the server refuses, and for a missing password', async () => {
      const questions = answer({
        'PostgreSQL URL': [
          'mysql://localhost/x',
          'postgres://yeo:100%@localhost/yeo',
          'postgres://yeo@localhost/yeo',
        ],
        'PostgreSQL password': 'secret',
      });
      expect((await init([])).code).toBe(0);
      expect(questions.filter((q) => q.includes('PostgreSQL URL'))).toHaveLength(3);
      expect(env()).toContain('DATABASE_URL=postgres://yeo:secret@localhost/yeo\n');
    });

    it('stores the provider key under the name that the configuration points to', async () => {
      answer({ 'AI provider?': '3', 'gemini API key': 'AIza-1' });
      await init([]);
      expect(env()).toContain('GOOGLE_GENERATIVE_AI_API_KEY=AIza-1\n');
      expect(loadConfig({ configPath: 'secureyeoman.yaml' }).model).toMatchObject({
        provider: 'gemini',
        model: 'gemini-2.0-flash',
        apiKeyEnv: 'GOOGLE_GENERATIVE_AI_API_KEY',
      });
    });

    it('asks for the address of Ollama instead of a key', async () => {
      answer({ 'AI provider?': '4', 'Ollama base URL': 'http://gpu:11434' });
      await init([]);
      expect(loadConfig({ configPath: 'secureyeoman.yaml' }).model).toMatchObject({
        provider: 'ollama',
        baseUrl: 'http://gpu:11434',
      });
    });

    it('quotes values that would change the meaning of the YAML', async () => {
      answer({ 'Model name': 'my "model" \\ #1: x' });
      await init([]);
      expect(loadConfig({ configPath: 'secureyeoman.yaml' }).model.model).toBe(
        'my "model" \\ #1: x'
      );
    });

    it('takes the port and the security answers', async () => {
      answer({ 'Gateway port': '80', 'Network Tools': 'y', 'Code Editor': 'n' });
      await init([]);
      const config = loadConfig({ configPath: 'secureyeoman.yaml' });
      expect(config.gateway.port).toBe(1024);
      expect(config.security).toMatchObject({ allowNetworkTools: true, allowCodeEditor: false });
    });

    it('does not ask for a personality, which only a running server can store', async () => {
      const questions = answer({});
      await init([]);
      expect(questions.join()).not.toContain('Agent name');
    });

    it('refuses to drop the answers when a config file exists', async () => {
      writeFileSync('secureyeoman.yaml', 'gateway:\n  port: 9000\n');
      const questions = answer({});
      const { code, err, out } = await init([]);
      expect(code).toBe(1);
      expect(err).toContain('secureyeoman.yaml already exists');
      expect(out).not.toContain('Next steps');
      expect(questions).toEqual([]);
      expect(readFileSync('secureyeoman.yaml', 'utf-8')).toContain('9000');
    });

    it('says how the other commands find a server on another port', async () => {
      expect((await init(['--non-interactive'])).out).not.toContain('export SECUREYEOMAN_URL');
      rmSync('secureyeoman.yaml');
      answer({ 'Gateway port': '9000' });
      expect((await init([])).out).toContain('export SECUREYEOMAN_URL=http://127.0.0.1:9000');
    });
  });

  describe('.env', () => {
    it('can only be read by its owner, also when it existed before', async () => {
      await init(['--non-interactive']);
      expect(statSync('.env').mode & 0o777).toBe(0o600);

      rmSync('secureyeoman.yaml');
      chmodSync('.env', 0o644);
      await init(['--non-interactive']);
      expect(statSync('.env').mode & 0o777).toBe(0o600);
    });

    it('keeps comments, order and other variables', async () => {
      writeFileSync('.env', '# mine\nFOO=1\nOPENAI_API_KEY=old\n\n# end\nBAR="a b"\n');
      answer({ 'AI provider?': '2', 'openai API key': 'new' });
      await init([]);
      expect(env()).toMatch(
        /^# mine\nFOO=1\nOPENAI_API_KEY=new\n\n# end\nBAR="a b"\nDATABASE_URL=/
      );
    });

    it('keeps the admin password that the database is encrypted with', async () => {
      writeFileSync('.env', 'SECUREYEOMAN_ADMIN_PASSWORD=mine\n');
      const { out } = await init(['--non-interactive']);
      expect(env()).toBe('SECUREYEOMAN_ADMIN_PASSWORD=mine\n');
      expect(out).toContain('SECUREYEOMAN_ADMIN_PASSWORD is already set');
    });

    it.each(['', '""', '  # set me'])('fills in an empty admin password: %s', async (empty) => {
      writeFileSync('.env', `SECUREYEOMAN_ADMIN_PASSWORD=${empty}\n`);
      await init(['--non-interactive']);
      expect(env()).toMatch(/^SECUREYEOMAN_ADMIN_PASSWORD=[0-9a-f]{32}\n$/);
    });

    it('does not print the secrets that it stores', async () => {
      const { out } = await init(['--non-interactive']);
      const password = /ADMIN_PASSWORD=(.*)/.exec(env())![1]!;
      expect(password).toHaveLength(32);
      expect(out).not.toContain(password);
      expect(out).not.toContain('SECUREYEOMAN_SIGNING_KEY');
    });

    it('quotes values with characters that .env files give a meaning', async () => {
      answer({ 'anthropic API key': 'a#b $HOME "c"' });
      await init([]);
      expect(parseEnv(env()).ANTHROPIC_API_KEY).toBe('a#b $HOME "c"');
      // Bun reads a backslash before the $, and would replace the name without one.
      vi.stubGlobal('Bun', {});
      await init(['--env-only']);
      vi.unstubAllGlobals();
      expect(env()).toContain(`ANTHROPIC_API_KEY='a#b \\$HOME "c"'\n`);
    });

    it('prints the settings when the user wants no file', async () => {
      answer({ 'Write .env file?': 'n', 'anthropic API key': 'sk-ant-1' });
      const { code, out } = await init([]);
      expect(code).toBe(0);
      expect(existsSync('.env')).toBe(false);
      expect(out).toMatch(/SECUREYEOMAN_ADMIN_PASSWORD=[0-9a-f]{32}/);
      expect(out).toContain('ANTHROPIC_API_KEY=sk-ant-1');
    });

    it('still writes the other settings when the user sets a password', async () => {
      answer({ 'Generate an admin password?': 'n', 'anthropic API key': 'sk-ant-1' });
      await init([]);
      expect(env()).toContain('ANTHROPIC_API_KEY=sk-ant-1');
      expect(env()).not.toContain('SECUREYEOMAN_ADMIN_PASSWORD');
    });
  });

  describe('--env-only', () => {
    it('writes the model and port as variables, and no config file', async () => {
      answer({ 'AI provider?': '2', 'openai API key': 'sk-1', 'Gateway port': '9000' });
      const { code, out, requests } = await init(['--env-only', '--token', 'jwt']);
      expect(code).toBe(0);
      expect(requests).toEqual([]);
      expect(existsSync('secureyeoman.yaml')).toBe(false);
      for (const line of [
        'SECUREYEOMAN_PROVIDER=openai',
        'SECUREYEOMAN_MODEL=gpt-4o',
        'SECUREYEOMAN_PORT=9000',
        'OPENAI_API_KEY=sk-1',
      ]) {
        expect(env().split('\n')).toContain(line);
      }
      expect(out).toContain('model.apiKeyEnv: OPENAI_API_KEY');
    });
  });

  it('fails instead of ending silently when the input ends', async () => {
    answer({}, 'Gateway port');
    const { code, err } = await init([]);
    expect(code).toBe(1);
    expect(err).toContain('Use --non-interactive without a terminal');
    expect(existsSync('.env')).toBe(false);
  });

  describe('a running server', () => {
    it('writes config files when there is no token to change the server with', async () => {
      const { code, out, requests } = await init(['--non-interactive'], () => ({ status: 'ok' }));
      expect(code).toBe(0);
      expect(out).toContain('pass --token or set SECUREYEOMAN_TOKEN');
      expect(requests).toHaveLength(1);
      expect(existsSync('secureyeoman.yaml')).toBe(true);
    });

    it('sends the token and the shapes that the routes take', async () => {
      answer({
        'Agent name': 'Jo',
        'AI provider?': '2',
        'openai API key': 'sk-1',
        'Network Tools': 'y',
        'Create an API key?': 'y',
        'Role?': '1',
      });
      const { code, out, requests } = await init(['--token', 'jwt'], ({ path }) =>
        path === '/api/v1/auth/api-keys' ? { id: 'k', key: 'sck_once' } : {}
      );
      expect(code).toBe(0);
      expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        'GET /health',
        'PUT /api/v1/secrets/OPENAI_API_KEY',
        'PATCH /api/v1/security/policy',
        'POST /api/v1/auth/api-keys',
        'POST /api/v1/soul/onboarding/complete',
      ]);
      const [, secret, policy, apiKey, onboarding] = requests;
      expect(secret!.body).toEqual({ value: 'sk-1' });
      expect(policy!.body).toEqual({
        allowCodeEditor: true,
        allowAdvancedEditor: false,
        allowIntentEditor: true,
        allowNetworkTools: true,
      });
      expect(apiKey!.body).toEqual({ name: 'Jo-cli', role: 'viewer' });
      expect(onboarding!.body).toMatchObject({
        agentName: 'Jo',
        defaultModel: { provider: 'openai', model: 'gpt-4o' },
      });
      for (const { headers } of requests.slice(1)) {
        expect(headers.Authorization).toBe('Bearer jwt');
      }
      expect(out).toContain('sck_once');
      expect(existsSync('.env')).toBe(false);
      expect(existsSync('secureyeoman.yaml')).toBe(false);
    });

    it('does not ask for settings that a running server does not take', async () => {
      const questions = answer({});
      await init(['--token', 'jwt'], () => ({}));
      expect(questions.join()).toContain('Agent name');
      expect(questions.join()).not.toMatch(/Gateway port|PostgreSQL/);
    });

    it('says why a step failed, and fails', async () => {
      answer({});
      const { code, out, err } = await init(['--token', 'jwt'], ({ path }) =>
        path === '/health' ? {} : gatewayError(403, 'Forbidden', 'Admin role required')
      );
      expect(code).toBe(1);
      expect(err).toContain('Security policy failed: Admin role required (HTTP 403)');
      expect(err).toContain('Agent "FRIDAY" failed: Admin role required (HTTP 403)');
      expect(out).not.toContain('Setup complete');
    });
  });

  describe('--vault', () => {
    it('needs a token, and says so before it asks anything', async () => {
      const questions = answer({});
      const { code, err } = await init(['--vault']);
      expect(code).toBe(1);
      expect(err).toContain('--vault requires a token');
      expect(questions).toEqual([]);
    });

    it('stores the secrets under the names of their variables', async () => {
      answer({ 'openai API key': 'sk-1', 'AI provider?': '2', 'PostgreSQL password': 'pw' });
      const { code, out } = await init(['--vault', '--vault-token', 'hvs.1']);
      expect(code).toBe(0);
      const stored = Object.fromEntries(mockVaultSet.mock.calls as [string, string][]);
      expect(Object.keys(stored).sort()).toEqual(
        [
          'DATABASE_URL',
          'OPENAI_API_KEY',
          'SECUREYEOMAN_ADMIN_PASSWORD',
          'SECUREYEOMAN_ENCRYPTION_KEY',
          'SECUREYEOMAN_SIGNING_KEY',
          'SECUREYEOMAN_TOKEN_SECRET',
          'SECUREYEOMAN_WEBHOOK_SECRET',
        ].map((name) => `secureyeoman/${name}`)
      );
      expect(existsSync('.env')).toBe(false);
      expect(out).toContain('The server does not fetch these from Vault');
      expect(out).not.toMatch(/sk-1|:pw@/);
    });

    it('keeps the generated keys that Vault has, and replaces what the user entered', async () => {
      mockVaultHas.mockResolvedValue(true);
      answer({ 'anthropic API key': 'sk-2' });
      const { code, out } = await init(['--vault', '--vault-token', 'hvs.1']);
      expect(code).toBe(0);
      expect(mockVaultSet.mock.calls.map(([key]) => key as string)).toEqual([
        'secureyeoman/DATABASE_URL',
        'secureyeoman/ANTHROPIC_API_KEY',
      ]);
      expect(out).toContain('secureyeoman/SECUREYEOMAN_ADMIN_PASSWORD is already set');
    });

    it('fails when a key cannot be stored', async () => {
      mockVaultSet.mockRejectedValue(new Error('permission denied'));
      const { code, err } = await init(['--non-interactive', '--vault', '--vault-token', 'hvs.1']);
      expect(code).toBe(1);
      expect(err).toContain('permission denied');
    });
  });
});
