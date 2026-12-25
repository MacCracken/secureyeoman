import { describe, expect, it } from 'vitest';
import { parseCron } from './cron.js';

/** Whether it is due at a local time. */
const due = (expression: string, time: string) => parseCron(expression)(new Date(time));

describe('parseCron', () => {
  it.each([
    // 2026-03-02 is a Monday
    ['* * * * *', '2026-03-02T09:07', true],
    ['0 9 * * 1-5', '2026-03-02T09:00', true],
    ['0 9 * * 1-5', '2026-03-01T09:00', false],
    ['0 9 * * 1-5', '2026-03-02T09:01', false],
    ['0,30 8-10/2 * * *', '2026-03-02T10:30', true],
    ['0,30 8-10/2 * * *', '2026-03-02T09:30', false],
    ['*/20 * * * *', '2026-03-02T09:40', true],
    ['10/20 * * * *', '2026-03-02T09:50', true],
    ['10/20 * * * *', '2026-03-02T09:00', false],
    ['0 0 * * 7', '2026-03-01T00:00', true],
    ['0 0 * * 0', '2026-03-01T00:00', true],
    // Two kinds of day: one is enough, unless one of them is "every"
    ['0 0 15 * 1', '2026-03-15T00:00', true],
    ['0 0 15 * 1', '2026-03-02T00:00', true],
    ['0 0 15 * 1', '2026-03-03T00:00', false],
    ['0 0 15 * *', '2026-03-02T00:00', false],
    ['0 0 1 1 *', '2026-01-01T00:00', true],
  ])('%s at %s: %s', (expression, time, expected) => {
    expect(due(expression, time)).toBe(expected);
  });

  it.each(['', '0 9 * *', '0 9 * * * *', '60 * * * *', '5-1 * * * *', '*/0 * * * *', '@daily'])(
    'refuses "%s"',
    (expression) => {
      expect(() => parseCron(expression)).toThrow();
    }
  );
});
