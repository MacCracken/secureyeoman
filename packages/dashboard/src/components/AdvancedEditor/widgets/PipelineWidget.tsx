import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle, XCircle, Loader2, Clock, GitMerge } from 'lucide-react';
import { fetchRecentWorkflowRuns, fetchWorkflowRun } from '../../../api/client';

function runStatusColor(status: string): string {
  if (status === 'completed') return 'text-green-500';
  if (status === 'failed') return 'text-red-500';
  return 'text-blue-500';
}

function StepIcon({ status }: { status: string }) {
  if (status === 'completed') return <CheckCircle className="w-3.5 h-3.5 text-green-500" />;
  if (status === 'failed') return <XCircle className="w-3.5 h-3.5 text-red-500" />;
  if (status === 'running') return <Loader2 className="w-3.5 h-3.5 text-blue-500 animate-spin" />;
  return <Clock className="w-3.5 h-3.5 text-muted-foreground" />;
}

interface Props {
  workflowRunId?: string;
  onConfigChange?: (runId: string) => void;
}

export function PipelineWidget({ workflowRunId, onConfigChange }: Props) {
  const [selectedRunId, setSelectedRunId] = useState(workflowRunId ?? '');

  const {
    data: recentRuns,
    isLoading: listLoading,
    error: listError,
  } = useQuery({
    queryKey: ['canvas-workflow-runs-list'],
    queryFn: () => fetchRecentWorkflowRuns(20),
    enabled: !selectedRunId,
  });

  const {
    data: runDetail,
    isLoading,
    error: runError,
  } = useQuery({
    queryKey: ['canvas-workflow-run', selectedRunId],
    queryFn: () => fetchWorkflowRun(selectedRunId),
    enabled: !!selectedRunId,
    refetchInterval: (query) => {
      const status = query.state.data?.run.status;
      return status === 'running' || status === 'pending' ? 2000 : false;
    },
  });
  const run = runDetail?.run;

  if (!selectedRunId) {
    return (
      <div className="flex flex-col h-full p-3 space-y-2 text-xs">
        <div className="flex items-center gap-1.5 font-medium">
          <GitMerge className="w-3.5 h-3.5" />
          Select a workflow run
        </div>
        {listLoading && <Loader2 className="animate-spin w-4 h-4" />}
        {listError && (
          <p role="alert" className="text-destructive">
            {listError.message}
          </p>
        )}
        {recentRuns?.runs.length === 0 && (
          <p className="text-muted-foreground">No workflow has run yet.</p>
        )}
        <div className="flex-1 overflow-auto space-y-1">
          {(recentRuns?.runs ?? []).map((r) => (
            <button
              key={r.id}
              onClick={() => {
                setSelectedRunId(r.id);
                onConfigChange?.(r.id);
              }}
              className="w-full text-left p-2 rounded-sm border hover:bg-muted/50 text-[11px]"
            >
              <div className="truncate">
                {r.workflowName}{' '}
                <span className="font-mono text-[10px] text-muted-foreground">
                  {r.id.slice(0, 8)}
                </span>
              </div>
              <div className={runStatusColor(r.status)}>{r.status}</div>
            </button>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full p-3 space-y-2 text-xs">
      <div className="flex items-center gap-1.5">
        <GitMerge className="w-3.5 h-3.5" />
        <span className="font-mono text-[10px] text-muted-foreground">
          {selectedRunId.slice(0, 8)}
        </span>
        {run && <span className={runStatusColor(run.status)}>{run.status}</span>}
        <button
          onClick={() => {
            setSelectedRunId('');
            onConfigChange?.('');
          }}
          className="ml-auto text-[10px] text-muted-foreground hover:text-foreground"
        >
          Change
        </button>
      </div>
      {isLoading && <Loader2 className="animate-spin w-4 h-4" />}
      {(runError ?? run?.error) && (
        <p role="alert" className="text-destructive">
          {runError?.message ?? run?.error}
        </p>
      )}
      <div className="flex-1 overflow-auto space-y-1">
        {(run?.stepRuns ?? []).map((step) => (
          <div
            key={step.id}
            className="flex items-center gap-2 p-1.5 rounded-sm border text-[11px]"
          >
            <StepIcon status={step.status} />
            <span className="flex-1 truncate">{step.stepName}</span>
            <span className="text-[9px] text-muted-foreground">{step.stepType}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
