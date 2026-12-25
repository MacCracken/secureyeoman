import { describe, expect, it } from 'vitest';
import { above, figure } from './figure';

describe('figure', () => {
  it('tells a figure that is not measured from a measured 0', () => {
    expect(figure(null)).toBe('not available');
    expect(figure(undefined)).toBe('not available');
    expect(figure(0)).toBe('0');
  });

  it('writes the figure as asked', () => {
    expect(figure(1234)).toBe((1234).toLocaleString());
    expect(figure(0.5, (v) => `${v * 100}%`)).toBe('50%');
  });
});

describe('above', () => {
  it('is never true for a figure that is not measured', () => {
    expect(above(null, -1)).toBe(false);
    expect(above(undefined, -1)).toBe(false);
    expect(above(2, 1)).toBe(true);
    expect(above(1, 1)).toBe(false);
  });
});
