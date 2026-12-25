import { describe, expect, it } from 'vitest';
import { splitText } from './split-text.js';

describe('splitText', () => {
  it('leaves a text alone that fits, or that has no limit', () => {
    expect(splitText('a b c', 5)).toEqual(['a b c']);
    expect(splitText('a b c')).toEqual(['a b c']);
  });

  it('breaks where a reader expects it', () => {
    expect(splitText('one two\nthree four\n\nfive six', 24)).toEqual([
      'one two\nthree four',
      'five six',
    ]);
    expect(splitText('one two\nthree four', 12)).toEqual(['one two', 'three four']);
    expect(splitText('one two three', 9)).toEqual(['one two', 'three']);
  });

  it('breaks a long word, but no emoji', () => {
    expect(splitText('abcdefgh', 3)).toEqual(['abc', 'def', 'gh']);
    expect(splitText('ab\u{1F600}cd', 3)).toEqual(['ab', '\u{1F600}c', 'd']);
  });
});
