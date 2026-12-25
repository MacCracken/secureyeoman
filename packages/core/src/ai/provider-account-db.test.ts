/**
 * Which key a request to a provider goes out with, and to whom its costs are booked. With the
 * gateway's own client, accounts, secrets and tables; only the provider is a stand-in.
 * Needs PostgreSQL, see vitest.db.config.ts.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIRequest, ModelConfig } from '@secureyeoman/shared';
import { SecretsManager } from '../security/secrets-manager.js';
import { setupTestDb, truncateAllTables } from '../test-setup.js';
import { AIClient } from './client.js';
import { CostBudgetChecker } from './cost-budget-checker.js';
import { ProviderAccountManager } from './provider-account-manager.js';
import { ProviderAccountStorage } from './provider-account-storage.js';
import { ProviderKeyValidator } from './provider-key-validator.js';

const request: AIRequest = { messages: [{ role: 'user', content: 'Hello' }], stream: false };

describe.skipIf(!process.env.TEST_DB_HOST)('the keys of provider accounts', () => {
  let server: Server;
  let address: string;
  let asked: string[];
  let storage: ProviderAccountStorage;
  let accounts: ProviderAccountManager;
  let client: AIClient;

  beforeAll(async () => {
    await setupTestDb();
    server = createServer((req, res) => {
      asked.push(`${req.url} ${req.headers.authorization}`);
      req.resume();
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify(
          req.method === 'GET'
            ? { data: [{ id: 'gpt-4o' }] }
            : {
                id: 'answer',
                model: 'gpt-4o',
                choices: [{ message: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 },
              }
        )
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(async () => {
    await truncateAllTables();
    asked = [];
    for (const name of Object.keys(process.env).filter((n) => n.endsWith('_API_KEY'))) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv('OPENAI_API_KEY', 'env-key');
    storage = new ProviderAccountStorage();
    accounts = new ProviderAccountManager({
      storage,
      secretsManager: new SecretsManager({ storageBackend: 'env' } as never),
      validator: new ProviderKeyValidator(),
    });
    client = new AIClient(
      {
        model: {
          provider: 'openai',
          model: 'gpt-4o',
          apiKeyEnv: 'OPENAI_API_KEY',
          baseUrl: `${address}/v1`,
          maxTokens: 100,
          temperature: 0,
          requestTimeoutMs: 5000,
          maxRequestsPerMinute: 1000,
          maxRetries: 0,
          retryDelayMs: 1,
          responseCache: { enabled: false },
          fallbacks: [],
        } as unknown as ModelConfig,
      },
      { getProviderAccountManager: () => accounts }
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    server.close();
  });

  /** The key and the path that a request goes out with. */
  async function sentWith(context?: Record<string, unknown>): Promise<string> {
    asked = [];
    await client.chat(request, context);
    return asked.join();
  }

  it('sends the key of the default account, and the one that a personality names', async () => {
    expect(await sentWith()).toBe('/v1/chat/completions Bearer env-key');

    const add = (label: string, isDefault = false) =>
      accounts.createAccount({ provider: 'openai', label, apiKey: `${label}-key`, isDefault });
    const main = await add('main', true);
    await new Promise((done) => setTimeout(done, 2)); // the name of the secret holds the time
    const team = await add('team');
    expect(await sentWith()).toBe('/v1/chat/completions Bearer main-key');
    expect(await sentWith({ accountId: team.id })).toBe('/v1/chat/completions Bearer team-key');

    // Changes count from the next request on
    await accounts.rotateKey(main.id, 'rotated-key');
    expect(await sentWith()).toBe('/v1/chat/completions Bearer rotated-key');
    await accounts.setDefault(team.id);
    expect(await sentWith()).toBe('/v1/chat/completions Bearer team-key');
    await accounts.updateAccount(team.id, { status: 'disabled', baseUrl: null });
    expect(await sentWith()).toBe('/v1/chat/completions Bearer rotated-key');
  });

  it('asks and checks the key at the address of the account', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'env-key');
    const { id } = await accounts.createAccount({
      provider: 'openai',
      label: 'proxy',
      apiKey: 'proxy-key',
      baseUrl: `${address}/proxy/`,
    });
    expect(await sentWith()).toMatch(/^\/proxy\/+chat\/completions Bearer proxy-key$/);
    asked = [];
    expect(await accounts.validateAccount(id)).toMatchObject({ status: 'active' });
    expect(asked).toEqual(['/proxy/models Bearer proxy-key']);
  });

  it('follows a key that is changed in the environment', async () => {
    expect(await accounts.importFromEnv()).toBe(1);
    expect(await sentWith()).toBe('/v1/chat/completions Bearer env-key');
    vi.stubEnv('OPENAI_API_KEY', 'new-key');
    expect(await sentWith()).toBe('/v1/chat/completions Bearer new-key');
  });

  it('lets go of the copy that earlier versions made of the key', async () => {
    const copy = await accounts.createAccount({
      provider: 'openai',
      label: 'openai (imported from env)',
      apiKey: 'old-key',
      isDefault: true,
    });
    expect(await accounts.importFromEnv()).toBe(0);
    expect(await sentWith()).toBe('/v1/chat/completions Bearer env-key');
    expect(process.env[copy.secretName]).toBeUndefined();

    // Deleting the account does not take the key away from the server
    await accounts.deleteAccount(copy.id);
    expect(process.env.OPENAI_API_KEY).toBe('env-key');
  });

  it('books the costs, so that the budget of the personality ends', async () => {
    await accounts.importFromEnv();
    const budget = { dailyUsd: 0.001 };
    const check = (id: string) => new CostBudgetChecker(storage).checkBudget(id, budget as never);
    expect(await check('friday')).toMatchObject({ allowed: true });

    await sentWith({ personalityId: 'friday' });
    await vi.waitFor(async () => {
      expect(await check('friday')).toMatchObject({ allowed: false, blockedBy: 'daily' });
    });
    expect(await check('other')).toMatchObject({ allowed: true });
    expect(await accounts.getCostSummary({})).toMatchObject([
      { provider: 'openai', totalRequests: 1, totalInputTokens: 1000 },
    ]);
  });

  it('has one default, however it is made', async () => {
    for (const label of ['first', 'second']) {
      await accounts.createAccount({ provider: 'openai', label, apiKey: label, isDefault: true });
    }
    const all = await accounts.listAccounts('openai');
    expect(all.filter((a) => a.isDefault).map((a) => a.label)).toEqual(['second']);
  });
});
