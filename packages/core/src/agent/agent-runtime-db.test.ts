/**
 * The agent with all its real parts: only the AI provider is a stand-in.
 * Needs PostgreSQL, see vitest.db.config.ts.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPool, initPool } from '../storage/pg-pool.js';
import { localServer, type LocalServer } from './__tests__/local-server.js';
import { createAgentRuntime, type AgentRuntime } from './agent-runtime.js';

const { TEST_DB_HOST: host } = process.env;

describe.skipIf(!host)('an agent with a database', () => {
  const database = {
    host: host!,
    port: Number(process.env.TEST_DB_PORT ?? '5432'),
    database: process.env.TEST_DB_NAME ?? 'secureyeoman_test',
    user: process.env.TEST_DB_USER ?? 'secureyeoman',
    ssl: false,
    poolSize: 5,
  };
  const password = process.env.TEST_DB_PASSWORD ?? 'secureyeoman_dev';
  let provider: LocalServer;
  let agent: AgentRuntime;

  beforeAll(async () => {
    provider = await localServer(({ body }) => ({
      id: 'c',
      object: 'chat.completion',
      model: body.model,
      choices: [
        { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hello!' } },
      ],
    }));
    vi.stubEnv('DATABASE_URL', undefined);
    vi.stubEnv('POSTGRES_PASSWORD', password);
    vi.stubEnv('SECUREYEOMAN_ADMIN_PASSWORD', 'Agent-pw-12345678');
    vi.stubEnv('OPENAI_API_KEY', 'openai-key');
    vi.stubEnv('ANTHROPIC_API_KEY', 'anthropic-key');
    vi.stubEnv('SECUREYEOMAN_PARENT_URL', undefined);
    vi.stubEnv('SECUREYEOMAN_AGENT_API_TOKEN', undefined);
    agent = await createAgentRuntime({
      host: '127.0.0.1',
      port: 0,
      config: {
        overrides: {
          core: { database },
          model: { provider: 'openai', model: 'stub', baseUrl: provider.url },
          a2a: { enabled: true },
        } as never,
      },
    });
  });
  afterAll(async () => {
    await agent?.shutdown();
    await provider?.close();
    vi.unstubAllEnvs();
    // The files that run after this one in the same process expect a pool.
    initPool({ ...database, password });
    await getPool().query('SELECT 1');
  });

  it('starts, and chats as its personality', async () => {
    const url = `http://127.0.0.1:${agent.getConfig()!.gateway.port}`;
    const health = (await (await fetch(`${url}/health`)).json()) as any;
    expect(health.personality).toBeTruthy();

    const response = await fetch(`${url}/api/v1/agent/chat`, {
      method: 'POST',
      body: JSON.stringify({ message: 'hi' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ response: 'Hello!' });
    const { headers, body } = provider.requests.at(-1)!;
    expect(headers.authorization).toBe('Bearer openai-key');
    const { messages } = body;
    expect(JSON.stringify(messages[0])).toContain(`You are ${health.personality}.`);
    expect(messages.at(-1)).toMatchObject({ role: 'user', content: 'hi' });
  });
});
