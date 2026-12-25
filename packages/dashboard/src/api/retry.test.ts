import { describe, it, expect } from 'vitest';
import { retryQuery } from './retry';

const answered = (status: number) => Object.assign(new Error('refused'), { status });

describe('retryQuery', () => {
  it.each([400, 401, 403, 404, 429, 501])('does not repeat what was answered with %i', (status) => {
    expect(retryQuery(0, answered(status))).toBe(false);
  });

  it.each([answered(500), answered(503), new TypeError('Failed to fetch')])(
    'repeats twice what may be over soon',
    (error) => {
      expect([0, 1, 2].map((failures) => retryQuery(failures, error))).toEqual([true, true, false]);
    }
  );
});
