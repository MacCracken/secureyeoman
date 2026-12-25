import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunCancelledError, RunningRuns } from './running-runs.js';
import { sleep } from './sleep.js';

describe('RunningRuns', () => {
  const isCancelled = vi.fn<(runId: string) => Promise<boolean>>();
  const runs = new RunningRuns(isCancelled);

  beforeEach(() => {
    vi.useFakeTimers();
    isCancelled.mockReset().mockResolvedValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ends the work of the run that is cancelled, and no other', async () => {
    const first = runs.supervise('1', undefined, (signal) => sleep(60_000, signal));
    const second = runs.supervise('2', undefined, async (signal) => {
      await sleep(60_000, signal);
      return 'done';
    });
    runs.cancel('1');
    await expect(first).rejects.toThrow(RunCancelledError);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await second).toBe('done');
  });

  it('ends the work with that of which it is a part', async () => {
    const outer = runs.supervise('outer', undefined, (signal) =>
      runs.supervise('inner', signal, (inner) => sleep(60_000, inner))
    );
    runs.cancel('outer');
    await expect(outer).rejects.toThrow(RunCancelledError);
  });

  it('notices a cancel through another gateway, also after a failed look', async () => {
    isCancelled.mockRejectedValueOnce(new Error('no connection')).mockResolvedValue(true);
    const work = runs.supervise('1', undefined, (signal) => sleep(60_000, signal));
    const ended = expect(work).rejects.toThrow(RunCancelledError);
    await vi.advanceTimersByTimeAsync(11_000);
    await ended;
    expect(isCancelled).toHaveBeenCalledTimes(2);

    // Nothing goes on asking once the work has ended
    await vi.advanceTimersByTimeAsync(60_000);
    expect(isCancelled).toHaveBeenCalledTimes(2);
  });
});
