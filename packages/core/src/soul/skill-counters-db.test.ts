/**
 * How often a skill was used, as the dashboard shows it: "Used" and, with the number of times its
 * instructions were given to the model, "Routing precision".
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrainManager } from '../brain/manager.js';
import { BrainStorage } from '../brain/storage.js';
import { AuditChain, InMemoryAuditStorage } from '../logging/audit-chain.js';
import { createNoopLogger } from '../logging/logger.js';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../test-setup.js';
import { SoulManager } from './manager.js';
import { SoulStorage } from './storage.js';

const deps = {
  auditChain: new AuditChain({
    storage: new InMemoryAuditStorage(),
    signingKey: 'test-signing-key-must-be-at-least-32-chars!!',
  }),
  logger: createNoopLogger(),
};

/** With a brain the skills are its skills, as in the gateway; without one the soul keeps them. */
const createSoul = (withBrain: boolean) =>
  new SoulManager(
    new SoulStorage(),
    { enabled: true, learningMode: ['user_authored'], maxSkills: 50, maxPromptTokens: 4096 },
    deps,
    withBrain
      ? new BrainManager(
          new BrainStorage(),
          {
            enabled: true,
            maxMemories: 100,
            maxKnowledge: 100,
            contextWindowMemories: 10,
          } as never,
          deps
        )
      : undefined
  );

beforeAll(async () => {
  await setupTestDb();
});

afterAll(async () => {
  await teardownTestDb();
});

beforeEach(async () => {
  await truncateAllTables();
});

describe.each([
  ['the brain', true],
  ['the soul', false],
])('the counters of a skill in %s', (_where, withBrain) => {
  it('go up when a message has its instructions given to the model', async () => {
    const soul = createSoul(withBrain);
    const skill = (name: string, triggerPatterns: string[]) =>
      soul.createSkill({
        name,
        description: '',
        instructions: `How to do ${name}`,
        tools: [],
        triggerPatterns,
        enabled: true,
        source: 'user',
        status: 'active',
      } as never);
    const review = await skill('code-review', ['review']);
    const goal = await skill('weekly-goal', ['weekly']);
    const other = await skill('translation', ['translate']);
    // A skill of an active goal is given with every message
    soul.setIntentManager({
      getGoalSkillSlugs: () => new Set(['weekly-goal']),
      composeSoulContext: async () => '',
    } as never);
    const counts = async (id: string) => {
      const { usageCount, invokedCount, lastUsedAt } = (await soul.getSkill(id))!;
      return { usageCount, invokedCount, used: lastUsedAt !== null };
    };

    // The preview of the prompt in the dashboard has no message
    expect(await soul.composeSoulPrompt()).toContain('How to do translation');
    await soul.composeSoulPrompt('Please review this');
    await soul.composeSoulPrompt('A second review');

    await vi.waitFor(async () => {
      expect(await counts(review.id)).toEqual({ usageCount: 2, invokedCount: 2, used: true });
    });
    await vi.waitFor(async () => {
      expect(await counts(goal.id)).toEqual({ usageCount: 0, invokedCount: 2, used: false });
    });
    expect(await counts(other.id)).toEqual({ usageCount: 0, invokedCount: 0, used: false });
  });
});
