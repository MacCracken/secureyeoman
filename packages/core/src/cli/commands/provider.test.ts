import { PassThrough } from 'node:stream';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderAccountManager } from '../../ai/provider-account-manager.js';
import { registerProviderAccountRoutes } from '../../ai/provider-account-routes.js';
import { gatewayError, runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import { providerCommand } from './provider.js';

const account = {
  id: 'acc-1',
  provider: 'anthropic',
  label: 'My Key',
  status: 'active',
  isDefault: true,
  accountInfo: null,
};
const refused = { ...account, status: 'invalid', accountInfo: { error: 'HTTP 401' } };
const cost = {
  accountId: 'acc-1',
  provider: 'anthropic',
  label: 'My Key',
  totalCostUsd: 1.5,
  totalInputTokens: 1000,
  totalOutputTokens: 500,
  totalRequests: 10,
};

const known = (id: string, value: object = account) => (id === 'acc-1' ? value : null);
const manager = {
  listAccounts: vi.fn(async () => [account, { ...account, id: 'acc-2', isDefault: false }]),
  createAccount: vi.fn(async () => account),
  validateAccount: vi.fn(async (id: string) => known(id)),
  setDefault: vi.fn(async (id: string) => known(id)),
  rotateKey: vi.fn(async (id: string, _key: string) => known(id)),
  getCostSummary: vi.fn(async () => [cost, { ...cost, provider: 'openai', label: 'GPT Key' }]),
};

let server: Answer;
const realStdin = process.stdin;
function stdin(input: string, extra: object = {}): void {
  const stream = Object.assign(new PassThrough(), extra);
  stream.end(input);
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

beforeEach(async () => {
  vi.clearAllMocks();
  stdin('');
  const app = Fastify();
  registerProviderAccountRoutes(app, {
    providerAccountManager: manager as unknown as ProviderAccountManager,
  });
  await app.ready();
  server = servedBy(app);
});
afterEach(() => {
  Object.defineProperty(process, 'stdin', { value: realStdin, configurable: true });
});

const provider = (...argv: string[]) => runCommand(providerCommand, argv, server);

describe('provider', () => {
  it.each(['--help', '-h'])('shows help with %s', async (flag) => {
    const { code, out } = await provider(flag);
    expect(code).toBe(0);
    expect(out).toContain('set-default');
    expect(out).toContain('process list');
  });

  it('refuses a missing and an unknown subcommand', async () => {
    expect(await provider()).toMatchObject({
      code: 1,
      err: expect.stringContaining('Missing subcommand'),
    });
    expect(await provider('nope')).toMatchObject({
      code: 1,
      err: expect.stringContaining('Unknown subcommand'),
    });
  });

  it.each([
    ['add'],
    ['validate'],
    ['set-default'],
    ['rotate'],
    ['add', 'anthropic'],
    ['add', 'anthropic', '--label', 'x'],
    ['rotate', 'acc-1'],
    ['costs', '--days', 'x'],
  ])('%s: sends nothing without its arguments (%#)', async (...argv) => {
    const { code, err, requests } = await provider(...argv);
    expect(code).toBe(1);
    expect(err).not.toBe('');
    expect(requests).toEqual([]);
  });

  it('lists the accounts', async () => {
    const { code, out } = await provider('list', '--provider', 'anthropic');
    expect(manager.listAccounts).toHaveBeenCalledWith('anthropic');
    expect(code).toBe(0);
    expect(out).toContain('My Key [DEFAULT]');
    expect(out).toContain('ID       : acc-2');
    manager.listAccounts.mockResolvedValueOnce([]);
    expect((await provider('list')).out).toContain('No provider accounts');
  });

  it('adds an account with the key from a pipe, which no process list shows', async () => {
    stdin('sk-piped\n');
    const { code, out } = await provider('add', 'anthropic', '--label', 'My Key', '--default');
    expect(manager.createAccount).toHaveBeenCalledWith({
      provider: 'anthropic',
      label: 'My Key',
      apiKey: 'sk-piped',
      isDefault: true,
      baseUrl: undefined,
    });
    expect(code).toBe(0);
    expect(out).toBe('Account created: acc-1 (My Key)\n');
  });

  it('takes a key that is pasted into the terminal together with the line end', async () => {
    stdin('sk-pasted\r', { isTTY: true, setRawMode: () => undefined });
    const { code, out, err } = await provider('rotate', 'acc-1');
    expect(manager.rotateKey).toHaveBeenCalledWith('acc-1', 'sk-pasted');
    expect(code).toBe(0);
    expect(out).toBe('Key rotated: My Key → active\n');
    expect(err).toContain('New API key: ');
    expect(out + err).not.toContain('sk-pasted');
  });

  it('takes the key from --key', async () => {
    await provider('rotate', 'acc-1', '--key', 'sk-flag');
    expect(manager.rotateKey).toHaveBeenCalledWith('acc-1', 'sk-flag');
  });

  it('fails, with the reason, when the key does not work', async () => {
    manager.validateAccount.mockResolvedValue(refused);
    const { code, out } = await provider('validate', 'acc-1');
    expect(code).toBe(1);
    expect(out).toBe('Account acc-1: invalid (HTTP 401)\n');
    const json = await provider('validate', 'acc-1', '--json');
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toMatchObject({ status: 'invalid' });
    manager.validateAccount.mockImplementation(async (id) => known(id));
    expect(await provider('validate', 'acc-1')).toMatchObject({
      code: 0,
      out: 'Account acc-1: active\n',
    });

    manager.rotateKey.mockResolvedValueOnce(refused);
    const rotated = await provider('rotate', 'acc-1', '--key', 'bad');
    expect(rotated.code).toBe(1);
    expect(rotated.out).toBe('Key rotated: My Key → invalid (HTTP 401)\n');
  });

  it('sets the default', async () => {
    const { code, out } = await provider('set-default', 'acc-1');
    expect(code).toBe(0);
    expect(out).toBe('Default set: My Key (anthropic)\n');
  });

  it('shows the costs of one provider', async () => {
    const { code, out, requests } = await provider('costs', '--provider', 'anthropic');
    // accountId would be compared with the name of the provider.
    expect(requests[0]!.query).toEqual({});
    expect(code).toBe(0);
    expect(out).toContain('$1.5000');
    expect(out).not.toContain('GPT Key');
    expect(JSON.parse((await provider('costs', '--provider', 'openai', '--json')).out)).toEqual([
      expect.objectContaining({ label: 'GPT Key' }),
    ]);
    expect((await provider('costs', '--provider', 'grok')).out).toContain('No cost data');
  });

  it('shows the costs of the last days', async () => {
    const before = Date.now() - 7 * 86_400_000;
    await provider('costs', '--days', '7');
    const { from } = (manager.getCostSummary.mock.calls as unknown as [{ from: number }][])[0]![0];
    expect(from).toBeGreaterThanOrEqual(before);
    expect(from).toBeLessThanOrEqual(Date.now() - 7 * 86_400_000);
  });

  it('shows why the server refuses', async () => {
    for (const argv of [
      ['validate', 'a/b'],
      ['set-default', 'a/b'],
      ['rotate', 'a/b', '--key', 'k'],
    ]) {
      const { code, err, requests } = await provider(...argv);
      expect(requests[0]!.path).toContain('/provider-accounts/a%2Fb/');
      expect(code).toBe(1);
      expect(err).toContain('Account not found (HTTP 404)');
    }
    for (const argv of [['list'], ['costs'], ['add', 'x', '--label', 'y', '--key', 'k']]) {
      const { code, err } = await runCommand(providerCommand, argv, () =>
        gatewayError(403, 'Forbidden', 'No access')
      );
      expect(code).toBe(1);
      expect(err).toContain('No access (HTTP 403)');
    }
  });

  it('says that adding needs a license', async () => {
    const { code, err } = await runCommand(
      providerCommand,
      ['add', 'x', '--label', 'y', '--key', 'k'],
      () => Response.json({ error: 'License', feature: 'provider_management' }, { status: 402 })
    );
    expect(code).toBe(1);
    expect(err).toContain('requires an Enterprise license (feature: provider_management)');
  });

  it('prints JSON and sends the token', async () => {
    for (const argv of [
      ['list'],
      ['costs'],
      ['set-default', 'acc-1'],
      ['rotate', 'acc-1', '--key', 'k'],
      ['add', 'x', '--label', 'y', '--key', 'k'],
    ]) {
      const { code, out, requests } = await provider(...argv, '--json', '--token', 'jwt');
      expect(code, argv[0]).toBe(0);
      expect(() => JSON.parse(out), argv[0]).not.toThrow();
      expect(requests[0]!.headers.Authorization, argv[0]).toBe('Bearer jwt');
    }
  });
});
