import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { GitBranch, RefreshCw } from 'lucide-react';
import { runCommand, shellQuote } from '../../editor/shared';

interface Props {
  worktreeId?: string;
}

export function GitPanelWidget({ worktreeId }: Props) {
  const cwd = worktreeId ? `.worktrees/${worktreeId}` : '.';
  const [commitMsg, setCommitMsg] = useState('');
  const [output, setOutput] = useState('');
  const [failed, setFailed] = useState(false);

  /** Shows what git answers. False when the command failed. */
  const runGit = async (args: string): Promise<boolean> => {
    let ok = true;
    try {
      setOutput(await runCommand(`git ${args}`, cwd));
    } catch (err) {
      ok = false;
      setOutput(err instanceof Error ? err.message : String(err));
    }
    setFailed(!ok);
    void refetch();
    return ok;
  };

  const commit = async () => {
    if (await runGit(`commit -m ${shellQuote(commitMsg)}`)) setCommitMsg('');
  };

  const {
    data: statusData,
    error: statusError,
    refetch,
  } = useQuery({
    queryKey: ['git-status', cwd],
    queryFn: () => runCommand('git status --porcelain', cwd),
    refetchInterval: 10_000,
  });

  return (
    <div className="flex flex-col h-full text-xs p-2 space-y-2">
      <div className="flex items-center gap-1 font-medium">
        <GitBranch className="w-3.5 h-3.5" />
        Git Panel
        <button
          onClick={() => void refetch()}
          className="ml-auto text-muted-foreground hover:text-foreground"
        >
          <RefreshCw className="w-3 h-3" />
        </button>
      </div>
      <div className="rounded-sm border p-1.5 bg-muted/30 font-mono text-[10px] max-h-20 overflow-auto">
        {statusError ? (
          <p role="alert" className="text-destructive">
            {statusError.message}
          </p>
        ) : (
          <pre>{statusData === '' ? 'Clean working tree' : (statusData ?? 'Loading...')}</pre>
        )}
      </div>
      <div className="flex gap-1">
        <button
          onClick={() => void runGit('add -A')}
          className="px-2 py-1 rounded-sm border hover:bg-muted"
        >
          Stage All
        </button>
        <button
          onClick={() => void runGit('diff --stat')}
          className="px-2 py-1 rounded-sm border hover:bg-muted"
        >
          Diff
        </button>
        <button
          onClick={() => void runGit('log --oneline -5')}
          className="px-2 py-1 rounded-sm border hover:bg-muted"
        >
          Log
        </button>
      </div>
      <div className="flex gap-1">
        <input
          className="flex-1 text-xs rounded-sm border px-1.5 py-1 bg-background"
          placeholder="Commit message..."
          value={commitMsg}
          onChange={(e) => {
            setCommitMsg(e.target.value);
          }}
        />
        <button
          onClick={() => void commit()}
          className="px-2 py-1 rounded-sm border hover:bg-muted"
          disabled={!commitMsg.trim()}
        >
          Commit
        </button>
      </div>
      {output && (
        <div
          role={failed ? 'alert' : undefined}
          className={`rounded-sm border p-1.5 bg-muted/30 font-mono text-[10px] max-h-24 overflow-auto ${failed ? 'text-destructive' : ''}`}
        >
          <pre>{output}</pre>
        </div>
      )}
    </div>
  );
}
