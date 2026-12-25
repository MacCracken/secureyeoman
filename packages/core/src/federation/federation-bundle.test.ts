/**
 * A personality on its way to another installation, with the real encryption.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  BodyConfigSchema,
  McpFeaturesSchema,
  PersonalitySchema,
  type PersonalityCreate,
} from '@secureyeoman/shared';
import { createNoopLogger } from '../logging/logger.js';
import { answerMode } from '../integrations/inbound-policy.js';
import { FederationManager } from './federation-manager.js';

const allOn = (features: object) => Object.fromEntries(Object.keys(features).map((k) => [k, true]));

/** One that may do everything on the installation it comes from. */
const mighty = PersonalitySchema.parse({
  id: 'p-1',
  name: 'Mighty',
  systemPrompt: 'You are mighty.',
  traits: { humor: 'dry' },
  isActive: true,
  isDefault: true,
  createdAt: 1,
  updatedAt: 1,
  body: {
    enabled: true,
    capabilities: ['vision', 'limb_movement'],
    creationConfig: allOn(BodyConfigSchema.parse(undefined).creationConfig),
    mcpFeatures: allOn(McpFeaturesSchema.parse(undefined)),
    selectedServers: ['YEOMAN MCP'],
    selectedIntegrations: ['gmail'],
    integrationAccess: [
      { id: 'gmail', mode: 'auto' },
      { id: 'github', mode: 'draft' },
    ],
    omnipresentMind: true,
    resourcePolicy: {
      automationLevel: 'semi_auto',
      deletionMode: 'request',
      rateLimitConfig: { enabled: false },
    },
    contentGuardrails: { blockListAdditions: ['secret'], piiMode: 'disabled' },
    guardrailPipeline: { disabledFilters: ['response-guard'] },
    strictSystemPromptConfidentiality: false,
    knowledgeMode: 'hybrid',
  },
  brainConfig: { proactiveConfig: { enabled: true, builtins: { dailyStandup: true } } },
});

async function transfer(personality: unknown): Promise<PersonalityCreate> {
  const createPersonality = vi.fn((data: unknown) => Promise.resolve(data));
  const manager = new FederationManager({
    storage: { logSync: vi.fn().mockResolvedValue(undefined) } as any,
    masterSecret: 'master',
    logger: createNoopLogger(),
    brainManager: { queryKnowledge: vi.fn().mockResolvedValue([]) } as any,
    soulManager: { getPersonality: () => Promise.resolve(personality), createPersonality },
  });
  const bundle = await manager.exportPersonalityBundle('p-1', 'a passphrase');
  return (await manager.importPersonalityBundle(bundle, 'a passphrase')) as PersonalityCreate;
}

describe('an imported personality', () => {
  it('keeps its character', async () => {
    const imported = await transfer(mighty);
    expect(imported).toMatchObject({
      name: 'Mighty',
      systemPrompt: 'You are mighty.',
      traits: { humor: 'dry' },
      body: { enabled: true, knowledgeMode: 'hybrid' },
    });
  });

  it('may only suggest on its integrations', async () => {
    expect((await transfer(mighty)).body.integrationAccess).toEqual([
      { id: 'gmail', mode: 'suggest' },
      { id: 'github', mode: 'suggest' },
    ]);
  });

  // The list of installations before the modes. Without any list it could use every integration.
  it('stays limited by the older list of integrations', async () => {
    const { body } = await transfer({
      ...mighty,
      body: { ...mighty.body, selectedIntegrations: ['gmail', 'slack'], integrationAccess: [] },
    });
    expect(body.integrationAccess).toEqual([
      { id: 'gmail', mode: 'suggest' },
      { id: 'slack', mode: 'suggest' },
    ]);
    expect(answerMode(body, { id: 'telegram', platform: 'telegram' })).toBeNull();
  });

  it('brings no other rights along', async () => {
    const imported = await transfer(mighty);
    const fresh = BodyConfigSchema.parse(undefined);
    for (const key of [
      'capabilities',
      'creationConfig',
      'mcpFeatures',
      'selectedServers',
      'selectedIntegrations',
      'omnipresentMind',
      'guardrailPipeline',
      'strictSystemPromptConfidentiality',
    ] as const) {
      expect(imported.body[key], key).toEqual(fresh[key]);
    }
    expect(imported.brainConfig).toBeUndefined();
    expect(imported).not.toHaveProperty('isActive');
    expect(imported).not.toHaveProperty('isDefault');
  });

  it('keeps what makes it stricter', async () => {
    const { body } = await transfer(mighty);
    expect(body.resourcePolicy).toEqual({
      automationLevel: 'semi_auto',
      deletionMode: 'request',
      emergencyStop: false,
    });
    expect(body.contentGuardrails).toEqual({
      blockListAdditions: ['secret'],
      blockedTopicAdditions: [],
    });
  });

  it('has to be a personality', async () => {
    await expect(transfer({ name: '' })).rejects.toThrow('no valid personality: name');
  });
});

describe('the knowledge in a bundle', () => {
  const entry = (n: number, personalityId: string | null, source = 'manual') => ({
    id: `k-${n}`,
    personalityId,
    topic: `topic ${n}`,
    content: `fact ${n}`,
    source,
    confidence: 0.9,
    supersedes: null,
    createdAt: 1,
    updatedAt: 1,
  });

  function twoInstallations(stored: ReturnType<typeof entry>[]) {
    const learn = vi.fn((..._given: unknown[]) => Promise.resolve({}));
    const warn = vi.fn();
    const manager = new FederationManager({
      storage: { logSync: vi.fn().mockResolvedValue(undefined) } as any,
      masterSecret: 'master',
      logger: { ...createNoopLogger(), warn } as any,
      brainManager: {
        queryKnowledge: ({ limit = 1000, offset = 0 }) =>
          Promise.resolve(stored.slice(offset, offset + limit)),
        learn,
      } as any,
      soulManager: {
        getPersonality: () => Promise.resolve(mighty),
        createPersonality: () => Promise.resolve({ id: 'p-new' }),
      },
    });
    const transfer = async () => {
      const bundle = await manager.exportPersonalityBundle('p-1', 'a passphrase');
      return manager.importPersonalityBundle(bundle, 'a passphrase');
    };
    return { transfer, learn, warn };
  }

  it('arrives with the new personality, without what others know', async () => {
    const { transfer, learn } = twoInstallations([
      entry(1, 'p-1'),
      entry(2, null),
      entry(3, 'p-other'),
      entry(4, 'p-1', 'base-knowledge'),
    ]);
    await transfer();
    expect(learn.mock.calls).toEqual([
      ['topic 1', 'fact 1', 'manual', 0.9, 'p-new'],
      ['topic 2', 'fact 2', 'manual', 0.9, 'p-new'],
    ]);
  });

  it('is at most 500 entries, however many of others lie before them', async () => {
    const others = Array.from({ length: 600 }, (_, n) => entry(n, 'p-other'));
    const own = Array.from({ length: 700 }, (_, n) => entry(n, 'p-1'));
    const { transfer, learn } = twoInstallations([...others, ...own]);
    await transfer();
    expect(learn).toHaveBeenCalledTimes(500);
  });

  it('that the brain refuses does not undo the import', async () => {
    const { transfer, learn, warn } = twoInstallations([entry(1, 'p-1'), entry(2, 'p-1')]);
    learn.mockRejectedValueOnce(new Error('too long'));
    await expect(transfer()).resolves.toEqual({ id: 'p-new' });
    expect(learn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ learned: 1, of: 2 }),
      expect.any(String)
    );
  });
});
