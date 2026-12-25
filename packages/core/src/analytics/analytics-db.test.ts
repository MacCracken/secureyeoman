/**
 * Conversation analytics against a real PostgreSQL. The engagement queries
 * compared chat timestamps, which are Unix milliseconds, with NOW().
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../test-setup.js';
import type { AIRequest } from '@secureyeoman/shared';
import type { AIClient } from '../ai/client.js';
import { ConversationStorage } from '../chat/conversation-storage.js';
import { createNoopLogger } from '../logging/logger.js';
import { getPool } from '../storage/pg-pool.js';
import { AnalyticsStorage } from './analytics-storage.js';
import { EngagementMetricsService } from './engagement-metrics.js';
import { EntityExtractor } from './entity-extractor.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** A conversation whose `messages` are the tool calls recorded on each message. */
async function makeConversation(
  id: string,
  opts: { personalityId?: string; createdAt: number; updatedAt?: number; messages: unknown[] }
): Promise<void> {
  const pool = getPool();
  const updatedAt = opts.updatedAt ?? opts.createdAt;
  await pool.query(
    `INSERT INTO chat.conversations (id, title, personality_id, message_count, created_at, updated_at)
     VALUES ($1, $1, $2, $3, $4, $5)`,
    [id, opts.personalityId ?? null, opts.messages.length, opts.createdAt, updatedAt]
  );
  for (const [i, calls] of opts.messages.entries()) {
    await pool.query(
      `INSERT INTO chat.messages (id, conversation_id, role, content, tool_calls_json, created_at)
       VALUES ($1, $2, $3, 'text', $4, $5)`,
      [
        `${id}-${i}`,
        id,
        i % 2 ? 'assistant' : 'user',
        calls === null ? null : JSON.stringify(calls),
        opts.createdAt + i,
      ]
    );
  }
}

describe('Conversation analytics (database)', () => {
  beforeAll(async () => {
    await setupTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
  });

  afterAll(async () => {
    await teardownTestDb();
  });

  describe('EngagementMetricsService', () => {
    const service = () => new EngagementMetricsService(getPool());

    it('measures the conversations begun in the period, of one personality or of all', async () => {
      const now = Date.now();
      // Four messages, still going on
      await makeConversation('long', {
        personalityId: 'p1',
        createdAt: now - 2 * DAY_MS,
        updatedAt: now - HOUR_MS,
        messages: [
          null,
          [{ toolName: 'a', success: true }],
          null,
          [{ toolName: 'b', success: false }],
        ],
      });
      // Two messages, silent for days: abandoned
      await makeConversation('dropped', {
        personalityId: 'p1',
        createdAt: now - 3 * DAY_MS,
        messages: [null, null],
      });
      // Two messages, but recent
      await makeConversation('fresh', {
        personalityId: 'p2',
        createdAt: now - HOUR_MS,
        messages: [null, null],
      });
      // Before the period
      await makeConversation('old', {
        personalityId: 'p1',
        createdAt: now - 40 * DAY_MS,
        messages: [null, null, null, null, null, null],
      });

      expect(await service().getMetrics('p1', 30)).toEqual({
        personalityId: 'p1',
        periodDays: 30,
        avgConversationLength: 3,
        followUpRate: 0.5,
        abandonmentRate: 0.5,
        toolCallSuccessRate: 0.5,
        totalConversations: 2,
      });
      expect(await service().getMetrics(null, 30)).toMatchObject({
        avgConversationLength: 2.67,
        followUpRate: 0.3333,
        abandonmentRate: 0.3333,
        totalConversations: 3,
      });
      expect(await service().getMetrics(null, 60)).toMatchObject({ totalConversations: 4 });
    });

    it('does not make up a success rate for tool calls without a recorded outcome', async () => {
      // What the chat routes store: no `success`. 'null' is JSON null, not SQL NULL.
      await makeConversation('c1', {
        createdAt: Date.now() - HOUR_MS,
        messages: [null, [{ toolName: 'web_search', label: 'web_search', isMcp: true }]],
      });
      await getPool().query(
        `INSERT INTO chat.messages (id, conversation_id, role, content, tool_calls_json, created_at)
         VALUES ('m-null', 'c1', 'assistant', 'text', 'null', 0),
                ('m-object', 'c1', 'assistant', 'text', '{"success": true}', 0)`
      );
      expect((await service().getMetrics(null, 7)).toolCallSuccessRate).toBeNull();
    });

    it('answers zeros for an empty database', async () => {
      expect(await service().getMetrics(null, 30)).toMatchObject({
        avgConversationLength: 0,
        followUpRate: 0,
        abandonmentRate: 0,
        toolCallSuccessRate: null,
        totalConversations: 0,
      });
    });
  });

  describe('AnalyticsStorage', () => {
    it('names the days of the sentiment trend as dates', async () => {
      const storage = new AnalyticsStorage(getPool());
      await getPool().query(
        `INSERT INTO analytics.turn_sentiments
           (conversation_id, message_id, personality_id, sentiment, score, analyzed_at)
         VALUES ('c1', 'm1', 'p1', 'positive', 0.5, NOW()),
                ('c1', 'm2', 'p1', 'negative', 0, NOW())`
      );
      expect(await storage.getSentimentTrend('p1', 7)).toEqual([
        {
          date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/),
          positive: 1,
          neutral: 0,
          negative: 1,
          avg_score: 0.25,
        },
      ]);
    });

    it('writes batches, and a second write of the same rows', async () => {
      const storage = new AnalyticsStorage(getPool());
      const sentiment = (messageId: string, score: number) => ({
        conversationId: 'c1',
        messageId,
        personalityId: 'p1',
        sentiment: 'positive' as const,
        score,
      });
      await storage.insertSentimentBatch([sentiment('m1', 0.5), sentiment('m2', 1)]);
      await storage.insertSentimentBatch([sentiment('m2', 0), sentiment('m3', 0.75)]);
      expect(await storage.getAvgSentimentForConversation('c1')).toBe(0.75);

      const entity = {
        conversationId: 'c1',
        personalityId: 'p1',
        entityType: 'person',
        entityValue: 'Ada',
        mentionCount: 2,
      };
      await storage.upsertEntityBatch([entity, { ...entity, conversationId: 'c2' }]);
      expect(await storage.getTopEntities('p1', 5)).toEqual([
        { entityType: 'person', entityValue: 'Ada', totalMentions: 4, conversationCount: 2 },
      ]);

      const phrase = {
        personalityId: 'p1',
        phrase: 'rate limit',
        frequency: 3,
        windowStart: '2026-01-01T00:00:00Z',
        windowEnd: '2026-01-08T00:00:00Z',
      };
      await storage.upsertKeyPhraseBatch([phrase, { ...phrase, phrase: 'deploy' }]);
      await storage.upsertKeyPhraseBatch([{ ...phrase, frequency: 9 }]);
      expect((await storage.getKeyPhrases('p1', 5)).map((p) => [p.phrase, p.frequency])).toEqual([
        ['rate limit', 9],
        ['deploy', 3],
      ]);
    });

    it('adds up a phrase that a model lists twice', async () => {
      const storage = new AnalyticsStorage(getPool());
      const phrase = {
        personalityId: 'p1',
        phrase: 'rate limit',
        frequency: 3,
        windowStart: '2026-01-01T00:00:00Z',
        windowEnd: '2026-01-08T00:00:00Z',
      };
      await storage.upsertKeyPhraseBatch([phrase, { ...phrase, frequency: 2 }]);
      expect(await storage.getKeyPhrases('p1', 5)).toMatchObject([
        { phrase: 'rate limit', frequency: 5 },
      ]);
    });
  });

  describe('EntityExtractor', () => {
    /** Runs the extraction with a model that gives `answer`; the conversations it was asked for. */
    async function run(answer: () => string): Promise<string[]> {
      const asked: string[] = [];
      const storage = new AnalyticsStorage(getPool());
      const chat = async (request: AIRequest) => {
        asked.push(/user: (.*)/.exec(String(request.messages[0]!.content))![1]!);
        return { content: answer() };
      };
      await new EntityExtractor(
        getPool(),
        { chat } as unknown as AIClient,
        storage,
        createNoopLogger()
      ).extractNew();
      return asked.sort();
    }

    const nothing = () => '{"entities":[],"keyPhrases":[]}';
    const now = Date.now();

    async function say(conversationId: string, content: string): Promise<void> {
      await new ConversationStorage().addMessage({ conversationId, role: 'user', content });
    }

    beforeEach(async () => {
      for (const id of ['a', 'b']) {
        await makeConversation(id, { createdAt: now, messages: [] });
        await say(id, `hello from ${id}`);
      }
    });

    it('asks once about a conversation without entities, and again when it has grown', async () => {
      expect(await run(nothing)).toEqual(['hello from a', 'hello from b']);
      expect(await run(nothing)).toEqual([]);

      // Another title says nothing about entities
      await new ConversationStorage().updateConversation('a', { title: 'Greetings' });
      expect(await run(nothing)).toEqual([]);

      await say('b', 'my name is Bob');
      const bob = '{"entities":[{"type":"person","value":"Bob","mentionCount":1}],"keyPhrases":[]}';
      expect(await run(() => bob)).toEqual(['hello from b']);
      expect(await new AnalyticsStorage(getPool()).getEntitiesByConversation('b')).toMatchObject([
        { entity_value: 'Bob' },
      ]);
      expect(await run(nothing)).toEqual([]);
    });

    it('asks again when the model could not be reached', async () => {
      const unreachable = () => {
        throw new Error('503');
      };
      expect(await run(unreachable)).toHaveLength(2);
      expect(await run(nothing)).toHaveLength(2);
      expect(await run(nothing)).toEqual([]);
    });

    it('is not held up by conversations without messages', async () => {
      for (let i = 0; i < 30; i++) {
        await makeConversation(`empty-${i}`, { createdAt: now + DAY_MS, messages: [] });
      }
      await run(nothing);
      expect(await run(nothing)).toEqual(['hello from a', 'hello from b']);
    });
  });
});
