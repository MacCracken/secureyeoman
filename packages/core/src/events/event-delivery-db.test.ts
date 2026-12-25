/**
 * From what happens in the gateway to the webhook of a subscription, with the gateway's own
 * storages, dispatcher, routes and tables; only the receiver is a stand-in.
 * Needs PostgreSQL, see vitest.db.config.ts.
 */

import { createHmac } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { setupTestDb, truncateAllTables } from '../test-setup.js';
import { getPool } from '../storage/pg-pool.js';
import { BrainStorage } from '../brain/storage.js';
import { ConversationStorage } from '../chat/conversation-storage.js';
import { ClassificationStore } from '../security/dlp/classification-store.js';
import { EgressStore } from '../security/dlp/egress-store.js';
import { WorkflowStorage } from '../workflow/workflow-storage.js';
import { EventDispatcher } from './event-dispatcher.js';
import { registerEventRoutes } from './event-routes.js';
import { EventSubscriptionStore } from './event-subscription-store.js';
import { ALL_EVENT_TYPES } from './types.js';

const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
const HOOK = 'https://hooks.example.com/yeoman';

describe.skipIf(!process.env.TEST_DB_HOST)('delivery of events to subscriptions', () => {
  let answer: () => Response;
  let received: {
    type: string;
    data: Record<string, unknown>;
    headers: Headers;
    body: string;
    redirect?: string;
  }[];
  let store: EventSubscriptionStore;
  let dispatcher: EventDispatcher;
  let app: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    await setupTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
    received = [];
    answer = () => new Response('ok');
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = String(init.body);
      const { headers, redirect } = init;
      received.push({ ...JSON.parse(body), headers: new Headers(headers), body, redirect });
      return answer();
    });
    store = new EventSubscriptionStore();
    dispatcher = new EventDispatcher({ store, logger: logger as never });
    app = Fastify();
    registerEventRoutes(app, { store, dispatcher });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app.close();
  });

  async function subscribe(over: Record<string, unknown> = {}) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/events/subscriptions',
      payload: { name: 'Hook', eventTypes: ALL_EVENT_TYPES, webhookUrl: HOOK, ...over },
    });
    return { status: res.statusCode, ...res.json() };
  }
  const types = () => received.map(({ type }) => type);

  it('tells a subscription what happens to chats, memories, workflows and classified data', async () => {
    const { status, subscription } = await subscribe({ secret: 'a signing secret' });
    expect(status).toBe(201);

    const chats = new ConversationStorage();
    const brain = new BrainStorage();
    const workflows = new WorkflowStorage();
    const classifications = new ClassificationStore();
    const egress = new EgressStore();
    for (const storage of [chats, brain, workflows, classifications, egress]) {
      storage.setEventPublisher(dispatcher.publish);
    }

    const chat = await chats.createConversation({ title: 'Plans', personalityId: null });
    await chats.addMessage({ conversationId: chat.id, role: 'user', content: 'private words' });
    await chats.branchFromMessage(chat.id, 0);
    await chats.deleteConversation(chat.id);

    const memory = await brain.createMemory({
      type: 'semantic',
      content: 'private words',
      source: 'chat',
    });
    await brain.createMemory({ type: 'episodic', content: 'old', source: 'chat', expiresAt: 1 });
    await brain.deleteMemory(memory.id);
    await brain.pruneExpiredMemories();

    const workflowId = '00000000-0000-4000-8000-000000000001';
    await getPool().query(
      `INSERT INTO workflow.definitions (id, name, created_at, updated_at) VALUES ($1, 'N', 0, 0)`,
      [workflowId]
    );
    for (const end of ['completed', 'failed'] as const) {
      const run = await workflows.createRun(workflowId, 'Nightly');
      await workflows.updateRun(run.id, { status: 'running', startedAt: 1 });
      await workflows.updateRun(run.id, { status: end, completedAt: 2 });
    }

    await classifications.create({
      contentId: 'doc-1',
      contentType: 'document',
      classificationLevel: 'restricted',
      autoLevel: 'restricted',
      manualOverride: false,
      overriddenBy: null,
      rulesTriggered: [],
      classifiedAt: 1,
      tenantId: 'default',
    });
    for (const actionTaken of ['allowed', 'blocked', 'warned'] as const) {
      await egress.record({
        destinationType: 'slack',
        destinationId: null,
        contentHash: 'h',
        classificationLevel: 'restricted',
        bytesSent: 1,
        policyId: null,
        actionTaken,
        scanFindings: [],
        userId: 'u1',
        personalityId: null,
        tenantId: 'default',
      });
    }

    const expected = [
      'conversation.started',
      'message.created',
      'conversation.started',
      'conversation.ended',
      'memory.created',
      'memory.created',
      'memory.deleted',
      'memory.deleted',
      'workflow.started',
      'workflow.completed',
      'workflow.started',
      'workflow.failed',
      'classification.created',
      'dlp.blocked',
      'dlp.warned',
    ];
    await vi.waitFor(() => expect(types().sort()).toEqual([...expected].sort()));

    const [message] = received.filter(({ type }) => type === 'message.created');
    expect(message.data).toMatchObject({ conversationId: chat.id, role: 'user' });
    expect(message.headers.get('x-event-type')).toBe('message.created');
    expect(message.headers.get('x-signature')).toBe(
      createHmac('sha256', 'a signing secret').update(message.body).digest('hex')
    );
    // What was said stays here
    expect(received.map(({ body }) => body).join()).not.toContain('private words');

    await vi.waitFor(async () => {
      const res = await app.inject(`/api/v1/events/subscriptions/${subscription.id}/deliveries`);
      expect(res.json().total).toBe(expected.length);
      expect(new Set(res.json().deliveries.map((d: any) => d.status))).toEqual(
        new Set(['delivered'])
      );
    });
  });

  it('reports nothing to those who did not ask for it', async () => {
    await subscribe({ eventTypes: ['dlp.blocked'] });
    await subscribe({ enabled: false });
    dispatcher.publish('memory.created', { memoryId: 'm1' });
    dispatcher.publish('dlp.blocked', { egressId: 'e1' }, 'another tenant');
    dispatcher.publish('dlp.blocked', { egressId: 'e2' });
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0].data).toEqual({ egressId: 'e2' });
  });

  it('tries again later, once for all servers, also after a restart in between', async () => {
    await subscribe({ retryPolicy: { maxRetries: 2, backoffMs: 1000 } });
    answer = () => new Response('busy', { status: 503 });
    dispatcher.publish('dlp.warned', { egressId: 'e1' });
    const status = async () =>
      (await getPool().query('SELECT status, attempts FROM events.deliveries')).rows;
    await vi.waitFor(async () =>
      expect(await status()).toEqual([{ status: 'retrying', attempts: 1 }])
    );
    expect(await dispatcher.processRetries()).toBe(0); // not due yet

    answer = () => new Response('ok');
    await getPool().query('UPDATE events.deliveries SET next_retry_at = 1');
    const other = new EventDispatcher({ store, logger: logger as never });
    const counts = await Promise.all([dispatcher.processRetries(), other.processRetries()]);
    expect(counts.sort()).toEqual([0, 1]);
    expect(received).toHaveLength(2);
    expect(await status()).toEqual([{ status: 'delivered', attempts: 2 }]);

    // A server that ended before the first attempt
    await getPool().query(`UPDATE events.deliveries SET status = 'pending', created_at = 1`);
    expect(await dispatcher.processRetries()).toBe(1);
    expect(received).toHaveLength(3);
  });

  it('refuses internal addresses, and keeps the secret to itself', async () => {
    for (const webhookUrl of ['http://127.0.0.1/x', 'http://169.254.169.254/', 'file:///etc/x']) {
      expect(await subscribe({ webhookUrl })).toMatchObject({
        status: 400,
        message: expect.stringContaining('webhookUrl'),
      });
    }
    expect((await subscribe({ retryPolicy: { maxRetries: 1e9, backoffMs: 0 } })).status).toBe(400);

    const { subscription } = await subscribe({ secret: 'a signing secret' });
    const url = `/api/v1/events/subscriptions/${subscription.id}`;
    const changed = await app.inject({ method: 'PUT', url, payload: { name: 'New' } });
    for (const answered of [
      subscription,
      changed.json().subscription,
      (await app.inject(url)).json().subscription,
      (await app.inject('/api/v1/events/subscriptions')).json().subscriptions[0],
    ]) {
      expect(answered).toMatchObject({ id: subscription.id, hasSecret: true });
      expect(JSON.stringify(answered)).not.toContain('a signing secret');
    }
    const moved = await app.inject({
      method: 'PUT',
      url,
      payload: { webhookUrl: 'http://localhost:9000' },
    });
    expect(moved.statusCode).toBe(400);

    // One that is in the database from before
    await getPool().query(`UPDATE events.subscriptions SET webhook_url = 'http://10.0.0.1/x'`);
    await app.inject({ method: 'POST', url: `${url}/test` });
    expect(received).toHaveLength(0);
    const { deliveries } = (await app.inject(`${url}/deliveries`)).json();
    expect(deliveries[0].error).toContain('private or internal network');
  });

  it('sends a test event to the tested subscription only', async () => {
    const { subscription } = await subscribe();
    await subscribe({ webhookUrl: 'https://other.example.com/' });
    await app.inject({
      method: 'POST',
      url: `/api/v1/events/subscriptions/${subscription.id}/test`,
    });
    expect(received).toHaveLength(1);
    expect(received[0].data).toMatchObject({ test: true });
    // Else the receiver could send the server to an internal address
    expect(received[0].redirect).toBe('manual');
  });
});
