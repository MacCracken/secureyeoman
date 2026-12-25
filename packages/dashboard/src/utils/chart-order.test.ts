import { describe, it, expect } from 'vitest';
import { seriesOrder } from './chart-order';

describe('seriesOrder', () => {
  it('ranks series in declared order, not alphabetically', () => {
    const rank = seriesOrder(['wins', 'losses', 'draws']);
    const items = [{ dataKey: 'draws' }, { dataKey: 'losses' }, { dataKey: 'wins' }];
    const sorted = [...items].sort((a, b) => rank(a) - rank(b));
    expect(sorted.map((i) => i.dataKey)).toEqual(['wins', 'losses', 'draws']);
  });
});
