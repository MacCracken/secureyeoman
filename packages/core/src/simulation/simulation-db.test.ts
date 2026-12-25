/**
 * The mood engine against a real PostgreSQL. simulation.composite_states was
 * missing, and since the callers swallow errors, a personality's mood never
 * reached the prompt.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../test-setup.js';
import { AuditChain, InMemoryAuditStorage } from '../logging/audit-chain.js';
import { createNoopLogger } from '../logging/logger.js';
import { BrainManager } from '../brain/manager.js';
import { BrainStorage } from '../brain/storage.js';
import { SoulManager } from '../soul/manager.js';
import { SoulStorage } from '../soul/storage.js';
import { MoodEngine } from './mood-engine.js';
import { SimulationStore } from './simulation-store.js';

describe('Simulation store and mood engine (database)', () => {
  let store: SimulationStore;
  let mood: MoodEngine;

  beforeAll(async () => {
    await setupTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
    store = new SimulationStore();
    mood = new MoodEngine({ store, logger: createNoopLogger() });
  });

  afterAll(async () => {
    await teardownTestDb();
  });

  it('returns a composite state as the JSON text it was given', async () => {
    expect(await store.getCompositeState('p1')).toBeNull();

    await store.upsertCompositeState('p1', '{"joy": 0.5}', '{"load":1}', null, null, null);
    await store.upsertCompositeState('p1', '{"joy": 0.7}', null, '{"level":2}', null, '{"h":3}');

    expect(await store.getCompositeState('p1')).toEqual({
      stateJson: '{"joy": 0.7}',
      stressJson: null,
      energyJson: '{"level":2}',
      flowJson: null,
      circadianJson: '{"h":3}',
    });
  });

  it('has no signal loop result for a personality without a composite state', async () => {
    expect(await mood.signalTick('p1')).toBeNull();
    expect(await mood.processSentimentAndTick('p1', 'Great!', {})).toBeNull();
  });

  it("puts a personality's mood into its prompt", async () => {
    const deps = {
      auditChain: new AuditChain({
        storage: new InMemoryAuditStorage(),
        signingKey: 'test-signing-key-must-be-at-least-32-chars!!',
      }),
      logger: createNoopLogger(),
    };
    const brain = new BrainManager(
      new BrainStorage(),
      { enabled: true, maxMemories: 100, maxKnowledge: 100 } as never,
      deps
    );
    const soulStorage = new SoulStorage();
    const soul = new SoulManager(
      soulStorage,
      { enabled: true, learningMode: ['user_authored'], maxSkills: 50, maxPromptTokens: 4096 },
      deps,
      brain
    );
    soul.setMoodEngine(mood);
    const personality = await soulStorage.createPersonality({
      name: 'Moody',
      description: '',
      systemPrompt: 'You are a test bot.',
      traits: {},
      sex: 'unspecified',
      voice: '',
      preferredLanguage: '',
      defaultModel: null,
      includeArchetypes: false,
    } as never);
    await mood.applyEvent(personality.id, {
      eventType: 'praise',
      valenceDelta: 0.9,
      arousalDelta: 0.9,
      source: 'test',
      metadata: {},
    });

    const prompt = await soul.composeSoulPrompt(undefined, personality.id);
    expect(prompt).toContain('## Current Emotional State');
    expect(prompt).toContain('valence: 0.90');
  });
});
