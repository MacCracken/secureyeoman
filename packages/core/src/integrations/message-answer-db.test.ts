/**
 * An answer from the platform to the platform, with the gateway's own router, task
 * executor, manager and tables; only the platform and the model are stand-ins.
 * Needs PostgreSQL, see vitest.db.config.ts.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { TaskType } from '@secureyeoman/shared';
import { setupTestDb, truncateAllTables } from '../test-setup.js';
import { getPool } from '../storage/pg-pool.js';
import { InputValidator } from '../security/input-validator.js';
import { RateLimiter } from '../security/rate-limiter.js';
import { initializeRBAC } from '../security/rbac.js';
import { AuditChain, InMemoryAuditStorage } from '../logging/audit-chain.js';
import { createTaskExecutor } from '../task/executor.js';
import { GroupChatStorage } from './group-chat-storage.js';
import { registerGroupChatRoutes } from './group-chat-routes.js';
import { IntegrationManager } from './manager.js';
import { MessageRouter } from './message-router.js';
import { RoutingRulesManager } from './routing-rules-manager.js';
import { RoutingRulesStorage } from './routing-rules-storage.js';
import { IntegrationStorage } from './storage.js';
import type { IntegrationDeps } from './types.js';
import { WebhookDeliveryStorage } from './webhook-delivery-storage.js';

const logger = {
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
};
const FRIDAY = { id: 'p-friday', name: 'Friday', mode: 'auto' };

describe.skipIf(!process.env.TEST_DB_HOST)('answers to messages of a platform', () => {
  let rateLimiter: RateLimiter;

  beforeAll(async () => {
    await setupTestDb();
    await initializeRBAC();
  });
  beforeEach(async () => {
    await truncateAllTables();
    vi.clearAllMocks();
  });
  afterEach(() => {
    rateLimiter.stop();
  });

  async function start(mode: 'auto' | 'draft' = 'auto') {
    const storage = new IntegrationStorage();
    const { id } = await storage.createIntegration({
      platform: 'slack',
      displayName: 'Team',
      enabled: true,
      config: { allowedSenders: 'U1' },
    });
    for (const [pid, name] of [
      [FRIDAY.id, FRIDAY.name],
      ['p-support', 'Support'],
    ]) {
      await getPool().query(
        `INSERT INTO soul.personalities (id, name, body, created_at, updated_at)
         VALUES ($1, $2, '{}', 0, 0)`,
        [pid, name]
      );
    }

    // The platform: what it receives, and a way to write to the bot
    const posted: { chatId: string; text: string; metadata?: Record<string, unknown> }[] = [];
    const platform = { up: true };
    let onMessage!: IntegrationDeps['onMessage'];
    const manager = new IntegrationManager(storage, {
      logger: logger as never,
      onMessage: (message) => router.handleInbound(message),
    });
    manager.registerPlatform('slack', () => ({
      platform: 'slack',
      platformRateLimit: { maxPerSecond: 50 },
      init: async (_config, deps) => void ({ onMessage } = deps),
      start: async () => undefined,
      stop: async () => undefined,
      isHealthy: () => true,
      sendMessage: async (chatId, text, metadata) => {
        if (!platform.up) throw new Error('platform away');
        return `ts-${posted.push({ chatId, text, metadata })}`;
      },
    }));

    const validator = new InputValidator({
      maxInputLength: 10_000,
      maxFileSize: 1_048_576,
      enableInjectionDetection: true,
    });
    rateLimiter = new RateLimiter({ defaultWindowMs: 60_000, defaultMaxRequests: 100 });
    const auditChain = new AuditChain({
      storage: new InMemoryAuditStorage(),
      signingKey: 'a'.repeat(64),
    });
    await auditChain.initialize();
    const executor = createTaskExecutor(validator, rateLimiter, auditChain);
    // The model
    const asked: any[] = [];
    executor.registerHandler({
      type: TaskType.QUERY,
      requiredPermissions: [{ resource: 'chat', action: 'execute' }],
      inGateway: true,
      execute: async (_task, _context, input) => {
        asked.push(input);
        return { content: `Answer ${asked.length}` };
      },
    });

    const router: MessageRouter = new MessageRouter({
      logger: logger as never,
      taskExecutor: executor,
      integrationManager: manager,
      integrationStorage: storage,
      deliveries: new WebhookDeliveryStorage(),
      isBlockedText: (text) => validator.validate(text).blocked,
      getPersonality: async (pid = FRIDAY.id) => ({
        id: pid,
        integrationAccess: [{ id, mode }],
      }),
    });
    const rules = new RoutingRulesStorage();
    router.setRoutingRulesManager(
      new RoutingRulesManager({
        storage: rules,
        integrationManager: manager,
        logger: logger as never,
      })
    );
    await manager.startAll();

    const app = Fastify();
    registerGroupChatRoutes(app, {
      groupChatStorage: new GroupChatStorage(),
      integrationManager: manager,
      integrationStorage: storage,
    });

    let ts = 1_700_000_000;
    return {
      id,
      app,
      posted,
      asked,
      platform,
      rules,
      async write(text: string, over: Record<string, unknown> = {}) {
        ts += 1;
        await onMessage({
          id: `sl_${ts}`,
          integrationId: id,
          platform: 'slack',
          direction: 'inbound',
          senderId: 'U1',
          senderName: 'Ann',
          chatId: 'C1',
          text,
          attachments: [],
          metadata: {},
          // As Slack counts
          timestamp: ts * 1000 + 0.123,
          ...over,
        } as never);
        await router.settled();
      },
      async drafts() {
        return (await app.inject('/api/v1/group-chat/drafts')).json().drafts as any[];
      },
      async send(draftId: string, payload?: object) {
        const url = `/api/v1/group-chat/drafts/${draftId}/send`;
        return (await app.inject({ method: 'POST', url, payload })).statusCode;
      },
    };
  }

  it('keeps the conversation, and only answers the senders in the settings', async () => {
    const { write, posted, asked, app, id } = await start();
    await write('Who wrote Faust?');
    await write('Hello bot', { senderId: 'U2', senderName: 'Eve' });
    await write('When?');

    expect(posted.map((p) => p.text)).toEqual(['Answer 1', 'Answer 2']);
    expect(asked[0].history).toEqual([]);
    expect(asked[1].history).toEqual([
      { role: 'user', content: 'Who wrote Faust?' },
      { role: 'assistant', content: 'Answer 1' },
    ]);

    // The group chat view has all of it, with the personality that answered
    const { messages } = (await app.inject(`/api/v1/group-chat/channels/${id}/C1/messages`)).json();
    expect(messages).toHaveLength(5);
    const answer = messages.find((m: any) => m.text === 'Answer 2');
    expect(answer).toMatchObject({ direction: 'outbound', personalityName: 'Friday' });
  });

  it('lets a routing rule choose the personality', async () => {
    const { write, asked, rules } = await start();
    await rules.create({
      name: 'Invoices',
      description: '',
      enabled: true,
      priority: 1,
      triggerPlatforms: [],
      triggerIntegrationIds: [],
      triggerChatIdPattern: null,
      triggerSenderIdPattern: null,
      triggerKeywordPattern: 'invoice',
      triggerDirection: 'inbound',
      actionType: 'personality',
      actionTargetIntegrationId: null,
      actionTargetChatId: null,
      actionPersonalityId: 'p-support',
      actionWebhookUrl: null,
      actionMessageTemplate: null,
    });
    await write('Hello');
    await write('Where is my invoice?');
    expect(asked.map((a) => a.personalityId)).toEqual(['p-friday', 'p-support']);
  });

  it('holds a draft back until a user sends it, once and as edited', async () => {
    const { write, posted, drafts, send } = await start('draft');
    await write('Can you come on Monday?', { metadata: { threadTs: '17.1' } });
    expect(posted).toEqual([]);
    const [draft] = await drafts();
    expect(draft).toMatchObject({
      mode: 'draft',
      question: 'Can you come on Monday?',
      senderName: 'Ann',
      text: 'Answer 1',
      integrationName: 'Team',
      platform: 'slack',
      personalityName: 'Friday',
    });

    expect(await send(draft.id, { text: ' ' })).toBe(400);
    expect(await send(draft.id, { text: 'Yes, at nine.' })).toBe(200);
    expect(posted).toEqual([
      {
        chatId: 'C1',
        text: 'Yes, at nine.',
        metadata: expect.objectContaining({ threadTs: '17.1' }),
      },
    ]);
    expect(await send(draft.id)).toBe(404);
    expect(await drafts()).toEqual([]);
  });

  it('keeps a draft that could not be sent, and forgets a discarded one', async () => {
    const { write, posted, drafts, send, platform, app } = await start('draft');
    await write('Hello?');
    const [draft] = await drafts();
    platform.up = false;
    expect(await send(draft.id)).toBe(502);
    expect(await drafts()).toHaveLength(1);

    const url = `/api/v1/group-chat/drafts/${draft.id}`;
    expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(204);
    expect(await drafts()).toEqual([]);
    platform.up = true;
    expect(await send(draft.id)).toBe(404);
    expect(posted).toEqual([]);
  });

  it('sends a reply from the dashboard into the thread that it answers', async () => {
    const { write, posted, app, id } = await start();
    await write('Hello', { senderId: 'U2', metadata: { threadTs: '18.1' } });
    const url = `/api/v1/group-chat/channels/${id}/C1/messages`;
    await app.inject({ method: 'POST', url, payload: { text: 'Hi Eve' } });
    expect(posted[0]).toMatchObject({ text: 'Hi Eve', metadata: { threadTs: '18.1' } });
  });
});
