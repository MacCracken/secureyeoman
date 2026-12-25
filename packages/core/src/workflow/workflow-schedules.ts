/**
 * WorkflowSchedules — starts the workflows whose schedule trigger is due.
 *
 * Every gateway looks each minute; the database lets only one of them have a due time.
 * What came due while no gateway ran is not made up for.
 */

import type { WorkflowTrigger } from '@secureyeoman/shared';
import type { SecureLogger } from '../logging/logger.js';
import { parseCron } from '../utils/cron.js';
import { errorToString } from '../utils/errors.js';

const MINUTE_MS = 60_000;
const CHECK_EVERY_MS = 15_000;
/** A process that was held up looks back this far, one that slept through a night does not. */
const LOOK_BACK_MS = 5 * MINUTE_MS;

/** Who saved a workflow, and with it what runs on its schedule. */
export interface ScheduleOwner {
  userId?: string;
  role?: string;
  /** The personality that did it, or for which it was done. */
  personalityId?: string;
}

export interface ScheduledWorkflow {
  id: string;
  name: string;
  triggers: WorkflowTrigger[];
  owner: ScheduleOwner;
}

/** Throws a message for whoever saves the workflow. */
export function validateSchedules(triggers: WorkflowTrigger[] = []): void {
  for (const { type, config } of triggers) {
    if (type !== 'schedule') continue;
    try {
      parseCron(String(config?.cron ?? ''));
    } catch (err) {
      throw Object.assign(new Error(`Invalid cron of a schedule trigger: ${errorToString(err)}`), {
        statusCode: 400,
      });
    }
  }
}

export interface WorkflowSchedulesDeps {
  storage: {
    listScheduled(): Promise<ScheduledWorkflow[]>;
    claimDueTime(workflowId: string, dueAt: number): Promise<boolean>;
  };
  /** Start the workflow with the rights of the owner; what they may not do ends as a failed run. */
  start(workflow: ScheduledWorkflow, input: Record<string, unknown>): Promise<void>;
  /** Whether the security policy allows workflows; asked each time. */
  isAllowed(): boolean;
  logger: SecureLogger;
}

export class WorkflowSchedules {
  private timer: NodeJS.Timeout | null = null;
  /** The last minute that was looked at. */
  private checked = 0;

  constructor(private readonly deps: WorkflowSchedulesDeps) {}

  start(): void {
    if (this.timer) return;
    this.checked = startOfMinute(Date.now());
    this.timer = setInterval(() => {
      this.check(Date.now()).catch((err: unknown) => {
        this.deps.logger.error({ error: errorToString(err) }, 'Workflow schedules not checked');
      });
    }, CHECK_EVERY_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Start what came due since the last check, up to and with the current minute. */
  async check(now: number): Promise<void> {
    const until = startOfMinute(now);
    const minutes: number[] = [];
    for (
      let minute = Math.max(this.checked + MINUTE_MS, until - LOOK_BACK_MS);
      minute <= until;
      minute += MINUTE_MS
    ) {
      minutes.push(minute);
    }
    if (minutes.length === 0) return;

    const scheduled = this.deps.isAllowed() ? await this.deps.storage.listScheduled() : [];
    this.checked = until;
    for (const minute of minutes) {
      for (const workflow of scheduled) await this.startIfDue(workflow, minute);
    }
  }

  private async startIfDue(workflow: ScheduledWorkflow, dueAt: number): Promise<void> {
    try {
      const time = new Date(dueAt);
      const due = workflow.triggers.filter(
        ({ type, config }) => type === 'schedule' && parseCron(String(config.cron))(time)
      );
      if (due.length === 0 || !(await this.deps.storage.claimDueTime(workflow.id, dueAt))) return;
      for (const { config } of due) {
        const input = config.input as Record<string, unknown> | undefined;
        await this.deps.start(workflow, {
          date: localDate(time),
          scheduledAt: time.toISOString(),
          ...input,
        });
      }
    } catch (err) {
      // One with a fault must not hold up the others
      this.deps.logger.error(
        { workflowId: workflow.id, error: errorToString(err) },
        'Scheduled workflow not started'
      );
    }
  }
}

function startOfMinute(time: number): number {
  return time - (time % MINUTE_MS);
}

function localDate(time: Date): string {
  const twoDigits = (n: number) => String(n).padStart(2, '0');
  return `${time.getFullYear()}-${twoDigits(time.getMonth() + 1)}-${twoDigits(time.getDate())}`;
}
