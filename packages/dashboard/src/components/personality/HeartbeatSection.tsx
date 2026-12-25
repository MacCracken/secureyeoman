import { useQuery } from '@tanstack/react-query';
import { Clock } from 'lucide-react';
import { fetchHeartbeatTasks } from '../../api/client';
import type { HeartbeatTask } from '../../types';
import { formatIntervalHuman, relativeTime, CollapsibleSection, FailureNote } from './shared';

/** Read only: the server has no route that changes a heartbeat task. */
export function HeartbeatTasksSection() {
  const { data: tasksData, error } = useQuery({
    queryKey: ['heartbeatTasks'],
    queryFn: fetchHeartbeatTasks,
  });
  const tasks = tasksData?.tasks ?? [];

  return (
    <div className="space-y-2">
      <FailureNote errors={[error]} />
      {tasksData && tasks.length === 0 && (
        <p className="text-xs text-muted-foreground">No heartbeat tasks configured.</p>
      )}
      {tasks.map((task: HeartbeatTask) => (
        <div
          key={task.name}
          className="text-sm bg-muted px-3 py-2 rounded-sm flex items-center gap-2 flex-wrap"
        >
          <strong>{task.name}</strong>
          <span className="text-[10px] uppercase px-1.5 py-0.5 rounded-sm bg-accent text-accent-foreground">
            {task.type}
          </span>
          <span
            className={`text-[10px] uppercase px-1.5 py-0.5 rounded ${
              task.enabled ? 'bg-success/20 text-success' : 'bg-muted text-muted-foreground'
            }`}
          >
            {task.enabled ? 'Enabled' : 'Disabled'}
          </span>
          <span className="text-xs text-muted-foreground flex items-center gap-1">
            <Clock className="w-3 h-3" />
            every {formatIntervalHuman(task.intervalMs ?? 60_000)}
          </span>
          <span className="text-xs text-muted-foreground">
            last: {task.lastRunAt ? relativeTime(task.lastRunAt) : 'never'}
          </span>
          {task.type === 'reflective_task' && task.config?.prompt != null && (
            <span className="text-xs italic text-muted-foreground truncate max-w-48">{`\u201C${String(task.config.prompt)}\u201D`}</span>
          )}
        </div>
      ))}
    </div>
  );
}

export function HeartSection() {
  return (
    <CollapsibleSection title="Heart — Pulse">
      <div>
        <h4 className="text-sm font-medium mb-2">Heartbeat Tasks</h4>
        <HeartbeatTasksSection />
      </div>
    </CollapsibleSection>
  );
}
