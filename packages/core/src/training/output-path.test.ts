import { afterEach, describe, expect, it, vi } from 'vitest';
import { OutputPathError, pathInside, trainingDir } from './output-path.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('trainingDir', () => {
  it('is a directory of its own in the data directory', () => {
    vi.stubEnv('SECUREYEOMAN_TRAINING_DIR', '');
    expect(trainingDir('/srv/sy/data')).toBe('/srv/sy/data/training');
  });

  it('can be set', () => {
    vi.stubEnv('SECUREYEOMAN_TRAINING_DIR', '/data/');
    expect(trainingDir('/srv/sy/data')).toBe('/data');
  });
});

describe('pathInside', () => {
  it.each([
    ['june.jsonl', '/data/june.jsonl'],
    ['june/../july.jsonl', '/data/july.jsonl'],
    ['/data/a/b.jsonl', '/data/a/b.jsonl'],
    ['.', '/data'],
  ])('takes %s', (requested, path) => {
    expect(pathInside('/data', requested)).toBe(path);
  });

  it.each(['/etc/cron.d/job', '../data-2/x', '/data-2/x', '/data/../etc/passwd', '/'])(
    'refuses %s',
    (requested) => {
      expect(() => pathInside('/data', requested)).toThrow(OutputPathError);
    }
  );
});
