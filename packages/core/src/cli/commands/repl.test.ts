import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as readline from 'node:readline';
import { PassThrough } from 'node:stream';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerIntegrationRoutes } from '../../integrations/integration-routes.js';
import type { IntegrationManager } from '../../integrations/manager.js';
import type { IntegrationStorage } from '../../integrations/storage.js';
import { gatewayError, runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import { replCommand } from './repl.js';

vi.mock('node:readline', async (original) => {
  const actual = await original<typeof readline>();
  return { ...actual, createInterface: vi.fn(actual.createInterface) };
});

const integration = {
  id: 'int-1',
  name: 'Team chat',
  platform: 'slack',
  enabled: true,
  status: 'connected',
  config: {},
};
const manager = {
  listIntegrations: vi.fn(async (): Promise<object[]> => [integration]),
  getIntegration: vi.fn(async (id: string) => (id === 'int-1' ? integration : null)),
  deleteIntegration: vi.fn(async (id: string) => id === 'int-1'),
  startIntegration: vi.fn(async (id: string) => {
    if (id !== 'int-1') throw new Error(`Integration ${id} not found`);
  }),
  stopIntegration: vi.fn(async () => undefined),
  getRunningCount: () => 1,
  isRunning: () => true,
  isHealthy: () => true,
};
const health = {
  status: 'ok',
  version: '0.5.5',
  uptime: 61_000,
  networkMode: 'local',
  checks: { database: true },
};
const info = {
  current: {
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    maxTokens: 4096,
    temperature: null,
    localFirst: false,
  },
  available: {},
};

let server: Answer;
let home: string;
const realStdin = process.stdin;

beforeEach(async () => {
  vi.clearAllMocks();
  home = mkdtempSync(join(tmpdir(), 'sy-repl-'));
  vi.stubEnv('HOME', home);
  const app = Fastify();
  registerIntegrationRoutes(app, {
    integrationManager: manager as unknown as IntegrationManager,
    integrationStorage: {} as unknown as IntegrationStorage,
  });
  app.get('/health', () => health);
  app.get('/api/v1/model/info', () => info);
  await app.ready();
  server = servedBy(app);
});
afterEach(() => {
  Object.defineProperty(process, 'stdin', { value: realStdin, configurable: true });
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true });
});

/** Types the lines, then ends the input as Ctrl+D does. */
function repl(lines: string[], argv: string[] = [], answer = server) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  stdin.end(lines.map((line) => `${line}\n`).join(''));
  return runCommand(replCommand, argv, answer);
}

describe('repl', () => {
  it('shows help', async () => {
    const { code, out } = await runCommand(replCommand, ['--help']);
    expect(code).toBe(0);
    expect(out).toContain('--url');
    expect(out).toContain('--token');
    expect(replCommand.aliases).toContain('shell');
  });

  it('needs a terminal', async () => {
    Object.defineProperty(process, 'stdin', { value: new PassThrough(), configurable: true });
    expect(await runCommand(replCommand, [])).toMatchObject({
      code: 1,
      err: expect.stringContaining('TTY'),
    });
  });

  it('greets, ignores empty lines, and keeps the history', async () => {
    const { code, out, requests } = await repl(['', '  ', 'help', 'nonsense']);
    expect(code).toBe(0);
    expect(requests).toEqual([]);
    expect(out).toContain('connected to http://127.0.0.1:18789');
    expect(out).toContain('Goodbye');
    expect(readFileSync(join(home, '.secureyeoman', 'repl_history'), 'utf8')).toBe(
      'help\nnonsense\n'
    );
    await repl([]);
    expect(vi.mocked(readline.createInterface)).toHaveBeenLastCalledWith(
      expect.objectContaining({ history: ['nonsense', 'help'] })
    );
  });

  it('completes only commands that exist', async () => {
    await repl([]);
    // readline puts its own function with a callback in place of the one it gets.
    const { completer } = vi.mocked(readline.createInterface).mock.calls[0]![0] as unknown as {
      completer: readline.AsyncCompleter;
    };
    const complete = (line: string) => {
      const done = vi.fn();
      completer(line, done);
      return (done.mock.calls[0] as [null, readline.CompleterResult])[1][0];
    };
    expect(complete('integration s')).toEqual([
      'integration show',
      'integration start',
      'integration stop',
    ]);
    expect(complete('co')).toEqual(['config']);
    // "create" is no command here.
    expect(complete('integration c')).toEqual([]);
  });

  it('answers one command after the other, also after the end of the input', async () => {
    let first = true;
    const { out, requests } = await repl(['health', 'config'], [], async (request) => {
      if (first) {
        first = false;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return server(request);
    });
    expect(requests.map((r) => r.path)).toEqual(['/health', '/api/v1/model/info']);
    expect(out).toMatch(/Status: ok {2}Version: 0\.5\.5 {2}Uptime: 1m 1s\n[^]*Model: [^]*Goodbye/);
  });

  it('shows the model settings', async () => {
    const { out } = await repl(['config']);
    expect(out).toContain('  Model:       anthropic/claude-sonnet-4-6\n');
    expect(out).toContain('  Temperature: default\n');
  });

  it('says which part of the server is down', async () => {
    const { out, err } = await repl(['health'], [], () =>
      Response.json({ ...health, status: 'error', checks: { database: false } }, { status: 503 })
    );
    expect(out).toContain('Status: error');
    expect(out).toContain('Not working: database');
    expect(err).toBe('');
  });

  it('manages the integrations with the token', async () => {
    const { out, err, requests } = await repl(
      [
        'integration list',
        'integration show int-1',
        'integration start int-1',
        'integration stop int-1',
        'integration delete int-1',
      ],
      ['--url', 'http://sy.test/', '--token', 'jwt']
    );
    expect(err).toBe('');
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /api/v1/integrations',
      'GET /api/v1/integrations/int-1',
      'POST /api/v1/integrations/int-1/start',
      'POST /api/v1/integrations/int-1/stop',
      'DELETE /api/v1/integrations/int-1',
    ]);
    expect(requests.every((r) => r.headers.Authorization === 'Bearer jwt')).toBe(true);
    expect(out).toMatch(/int-1 +Team chat +slack +true/);
    expect(out).toContain('"healthy": true');
    expect(out).toContain('Integration started.');
    expect(out).toContain('Integration stopped.');
    expect(out).toContain('Integration deleted.');
    manager.listIntegrations.mockResolvedValueOnce([]);
    expect((await repl(['integration list'])).out).toContain('No integrations.');
  });

  it('explains wrong input', async () => {
    const { err, requests } = await repl([
      'nonsense',
      'integration',
      'integration show',
      'integration start',
      'integration delete',
      'integration create',
    ]);
    expect(requests).toEqual([]);
    expect(err).toContain('Unknown command: nonsense');
    expect(err).toContain('Usage: integration <list|show|start|stop|delete> [id]');
    expect(err).toContain('Usage: integration show <id>');
    expect(err).toContain('Usage: integration start <id>');
    expect(err).toContain('Usage: integration delete <id>');
    expect(err).toContain('Unknown integration action: create');
  });

  it('shows why a command fails', async () => {
    const { err } = await repl([
      'integration show nope',
      'integration delete nope',
      'integration start nope',
    ]);
    expect(err).toBe(
      'Failed: Integration not found (HTTP 404)\n'.repeat(2) +
        'Failed: Integration nope not found (HTTP 400)\n'
    );
    const refused = await repl(['integration list', 'config', 'health'], [], () =>
      gatewayError(403, 'Forbidden', 'No access')
    );
    expect(refused.err.match(/No access \(HTTP 403\)/g)).toHaveLength(3);
    const down = await repl(['integration list', 'config', 'health'], [], () => {
      throw new Error('ECONNREFUSED');
    });
    expect(down.code).toBe(0);
    expect(down.err.match(/is the server running\?/g)).toHaveLength(3);
  });
});
