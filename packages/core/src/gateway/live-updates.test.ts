import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditEntry, Task, WorkflowRun } from '@secureyeoman/shared';
import { LiveUpdates } from './live-updates.js';

const task = (id: string, over: Partial<Task> = {}) =>
  ({ id, name: `Task ${id}`, type: 'execute', status: 'running', ...over }) as Task;
const entry = (event: string, message: string) =>
  ({
    id: `${event}-1`,
    event,
    level: 'warn',
    message,
    timestamp: 1,
    metadata: { password: 'not for the channel' },
  }) as unknown as AuditEntry;

describe('LiveUpdates', () => {
  let sent: [string, any][];
  let subscribed: Set<string>;
  let updates: LiveUpdates;

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    subscribed = new Set(['tasks', 'security', 'audit', 'workflows', 'group_chat', 'proactive']);
    updates = new LiveUpdates();
    updates.connect({
      broadcast: (channel, payload) => void sent.push([channel, payload]),
      hasSubscribers: (channel) => subscribed.has(channel),
    });
  });
  afterEach(() => {
    updates.disconnect();
    vi.useRealTimers();
  });
  const on = (channel: string) => sent.filter(([c]) => c === channel).map(([, p]) => p);

  it('sends the running tasks at a bearable rate, the newest state at the end', () => {
    for (let i = 1; i <= 50; i++) {
      updates.taskChanged(
        task(`t${i}`),
        Array.from({ length: i }, (_, n) => task(`t${n}`))
      );
    }
    expect(on('tasks').map((p) => p.total)).toEqual([1]);
    vi.advanceTimersByTime(250);
    expect(on('tasks').map((p) => p.total)).toEqual([1, 50]);
    vi.advanceTimersByTime(10_000);
    expect(on('tasks')).toHaveLength(2);
  });

  it('names a task that has ended, but not each question that was answered', () => {
    updates.taskChanged(task('t1', { status: 'failed', completedAt: 5 }), [task('t2')]);
    expect(on('tasks')).toEqual([
      {
        tasks: [expect.objectContaining({ id: 't2' })],
        total: 1,
        id: 't1',
        name: 'Task t1',
        status: 'failed',
      },
    ]);
    updates.taskChanged(task('t2', { type: 'query', status: 'completed', completedAt: 6 }), []);
    expect(on('tasks')[1]).toEqual({ tasks: [], total: 0 });
  });

  it('reports what needs attention on `security`, repeated ones together', () => {
    updates.audited(entry('auth_success', 'User signed in'));
    updates.audited(entry('ai_request', 'Request to a model'));
    for (let i = 0; i < 30; i++) updates.audited(entry('auth_failure', 'Wrong password'));
    updates.audited(entry('rate_limit', 'Too many requests'));

    expect(on('security')).toMatchObject([
      { type: 'auth_failure', message: 'Wrong password', count: 1 },
      { type: 'rate_limit', message: 'Too many requests' },
    ]);
    vi.advanceTimersByTime(10_000);
    expect(on('security')[2]).toMatchObject({
      type: 'auth_failure',
      message: 'Wrong password (29 times)',
      count: 29,
    });
  });

  it('sends the newest audit entry each second, without its metadata', () => {
    updates.audited(entry('config_change', 'First'));
    updates.audited(entry('config_change', 'Second'));
    updates.audited(entry('config_change', 'Third'));
    vi.advanceTimersByTime(1000);
    expect(on('audit').map((p) => [p.entry.message, p.count])).toEqual([
      ['First', 1],
      ['Third', 2],
    ]);
    expect(JSON.stringify(sent)).not.toContain('password');
  });

  it('sends each state of a workflow run, without its data', () => {
    const run = {
      id: 'r1',
      workflowId: 'w1',
      workflowName: 'Nightly',
      input: { key: 'secret input' },
      output: null,
      error: null,
      createdAt: 1,
    } as unknown as WorkflowRun;
    updates.runChanged({ ...run, status: 'running' });
    updates.runChanged({ ...run, status: 'completed' });
    expect(on('workflows').map((p) => [p.runId, p.workflowName, p.status])).toEqual([
      ['r1', 'Nightly', 'running'],
      ['r1', 'Nightly', 'completed'],
    ]);
    expect(JSON.stringify(sent)).not.toContain('secret input');
  });

  it('says which chat has something new', () => {
    updates.chatChanged('int-1', '42');
    updates.chatChanged('int-1', '42');
    updates.chatChanged('int-1', '43');
    expect(on('group_chat')).toEqual([
      { type: 'channel_updated', integrationId: 'int-1', chatId: '42' },
      { type: 'channel_updated', integrationId: 'int-1', chatId: '43' },
    ]);
  });

  it('is silent on channels without subscribers, and when the gateway has stopped', () => {
    updates.send('video_stream', { type: 'session_started' });
    updates.chatChanged('int-1', '42');
    updates.chatChanged('int-1', '42');
    updates.disconnect();
    vi.advanceTimersByTime(60_000);
    updates.taskChanged(task('t1'), []);
    expect(sent).toHaveLength(1);
  });
});
