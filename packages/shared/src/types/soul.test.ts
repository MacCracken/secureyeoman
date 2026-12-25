import { describe, it, expect } from 'vitest';
import { SkillCreateSchema } from './soul.js';

const skillWith = (trigger: Record<string, unknown>) =>
  SkillCreateSchema.safeParse({
    name: 'greeter',
    triggers: [
      { id: 't1', type: 'message', message: { type: 'message', patterns: ['hi'] }, ...trigger },
    ],
  });

describe('skill triggers', () => {
  it('need no cooldown', () => {
    expect(skillWith({}).data?.triggers[0]).toMatchObject({ id: 't1', cooldownMs: 0 });
    expect(skillWith({ cooldownMs: 0 }).success).toBe(true);
  });

  it('take a cooldown of whole milliseconds, not a negative one', () => {
    expect(skillWith({ cooldownMs: 60_000 }).data?.triggers[0]?.cooldownMs).toBe(60_000);
    expect(skillWith({ cooldownMs: -1 }).success).toBe(false);
    expect(skillWith({ cooldownMs: 0.5 }).success).toBe(false);
  });
});
