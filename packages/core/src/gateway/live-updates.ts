/**
 * LiveUpdates — says on the channels of /ws/metrics what happens in the server.
 *
 * The gateway checks on subscribing who may read a channel. Nothing is made for a channel that
 * nobody has subscribed to, and what can happen many times a second is summed up.
 */

import type { AuditEntry, Task, WorkflowRun } from '@secureyeoman/shared';

export interface LiveUpdateTarget {
  broadcast(channel: string, payload: unknown): void;
  hasSubscribers(channel: string): boolean;
}

/**
 * The events that somebody has to look at. The security page lists more of them, such as each
 * sign-in and each request to a model; on the channel each one would be a notification.
 */
const SECURITY_ALERTS = new Set([
  'auth_failure',
  'rate_limit',
  'injection_attempt',
  'permission_denied',
  'anomaly',
  'sandbox_violation',
  'break_glass_activated',
  'break_glass_activation_failed',
]);

const TASKS_EVERY_MS = 250;
const AUDIT_EVERY_MS = 1000;
const CHAT_EVERY_MS = 1000;
const SECURITY_EVERY_MS = 10_000;

interface Pause {
  timer: ReturnType<typeof setTimeout>;
  /** What happened since the last message, if something did */
  next: ((count: number) => unknown) | null;
  count: number;
}

export class LiveUpdates {
  private target: LiveUpdateTarget | null = null;
  private readonly pauses = new Map<string, Pause>();

  connect(target: LiveUpdateTarget): void {
    this.target = target;
  }

  disconnect(): void {
    this.target = null;
    for (const { timer } of this.pauses.values()) clearTimeout(timer);
    this.pauses.clear();
  }

  send(channel: string, payload: unknown): void {
    if (this.target?.hasSubscribers(channel)) this.target.broadcast(channel, payload);
  }

  /** The tasks that run now, and with a task that has ended its id, name and status. */
  taskChanged(task: Task, running: Task[]): void {
    const tasks = { tasks: running, total: running.length };
    // Whoever asked a question has the answer; that it was answered is no news
    const isNews = task.completedAt && !(task.type === 'query' && task.status === 'completed');
    if (isNews) {
      this.send('tasks', { ...tasks, id: task.id, name: task.name, status: task.status });
    } else {
      this.sendAtMostEvery(TASKS_EVERY_MS, 'tasks', 'tasks', () => tasks);
    }
  }

  audited(entry: AuditEntry): void {
    const { id, event, level, message, userId, timestamp } = entry;
    this.sendAtMostEvery(AUDIT_EVERY_MS, 'audit', 'audit', (count) => ({
      entry: { id, event, level, message, userId, timestamp },
      count,
    }));
    if (SECURITY_ALERTS.has(event)) {
      this.sendAtMostEvery(SECURITY_EVERY_MS, 'security', `security:${event}`, (count) => ({
        id,
        type: event,
        level,
        message: count > 1 ? `${message} (${count} times)` : message,
        userId,
        timestamp,
        count,
      }));
    }
  }

  /** Without its input and output, which can be large. */
  runChanged(run: WorkflowRun): void {
    const { id, workflowId, workflowName, status, error, startedAt, completedAt } = run;
    this.send('workflows', {
      runId: id,
      workflowId,
      workflowName,
      status,
      error,
      startedAt,
      completedAt,
    });
  }

  /**
   * A message was stored in the chat, or a draft for it. Without the text: reading the chat takes
   * more rights than this channel.
   */
  chatChanged(integrationId: string, chatId: string): void {
    const key = `group_chat:${integrationId}:${chatId}`;
    this.sendAtMostEvery(CHAT_EVERY_MS, 'group_chat', key, () => ({
      type: 'channel_updated',
      integrationId,
      chatId,
    }));
  }

  /**
   * Send now, unless something with the same key was sent less than `ms` ago: then the newest is
   * sent when they are over. `payload` gets the number of calls that it stands for.
   */
  private sendAtMostEvery(
    ms: number,
    channel: string,
    key: string,
    payload: (count: number) => unknown,
    count = 1
  ): void {
    if (!this.target?.hasSubscribers(channel)) return;
    const pause = this.pauses.get(key);
    if (pause) {
      pause.next = payload;
      pause.count += count;
      return;
    }
    this.target.broadcast(channel, payload(count));
    const timer = setTimeout(() => {
      const over = this.pauses.get(key);
      this.pauses.delete(key);
      if (over?.next) this.sendAtMostEvery(ms, channel, key, over.next, over.count);
    }, ms);
    timer.unref();
    this.pauses.set(key, { timer, next: null, count: 0 });
  }
}
