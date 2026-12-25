/** The runs of workflows, swarms and councils that this gateway works on, to end the work of one. */

/** Several gateways can share a database, and the one that is asked to cancel need not be the one at work. */
const CHECK_EVERY_MS = 5_000;

export class RunCancelledError extends Error {
  constructor() {
    super('The run was cancelled');
    this.name = 'RunCancelledError';
  }
}

export class RunningRuns {
  private readonly running = new Map<string, AbortController>();

  /** @param isCancelled Whether the database says that a run is cancelled. */
  constructor(private readonly isCancelled: (runId: string) => Promise<boolean>) {}

  /** Do the work of a run. Its signal fires when the run is cancelled, or the one it is part of. */
  async supervise<T>(
    runId: string,
    partOf: AbortSignal | undefined,
    work: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const stop = new AbortController();
    this.running.set(runId, stop);
    const check = setInterval(() => {
      this.isCancelled(runId).then(
        (cancelled) => {
          if (cancelled) this.cancel(runId);
        },
        () => undefined
      );
    }, CHECK_EVERY_MS);
    check.unref();
    try {
      return await work(partOf ? AbortSignal.any([stop.signal, partOf]) : stop.signal);
    } finally {
      clearInterval(check);
      this.running.delete(runId);
    }
  }

  cancel(runId: string): void {
    this.running.get(runId)?.abort(new RunCancelledError());
  }
}
