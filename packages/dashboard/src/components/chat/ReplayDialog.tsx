import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Play, X, Loader2 } from 'lucide-react';
import { fetchReplayJob, replayConversation } from '../../api/client';

interface ReplayDialogProps {
  conversationId: string;
  open: boolean;
  onClose: () => void;
  /** The replies are all there. Until then the new conversation is empty or half done. */
  onReplayDone?: (replayConversationId: string) => void;
}

export function ReplayDialog({ conversationId, open, onClose, onReplayDone }: ReplayDialogProps) {
  const queryClient = useQueryClient();
  const [model, setModel] = useState('');
  const [provider, setProvider] = useState('');
  const [personalityId, setPersonalityId] = useState('');

  const replayMutation = useMutation({
    mutationFn: () =>
      replayConversation(conversationId, {
        model,
        provider,
        personalityId: personalityId || undefined,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    },
  });

  // The server answers at once and asks the questions afterwards.
  const { replayJobId, replayConversationId } = replayMutation.data ?? {};
  const { data: job, error: jobError } = useQuery({
    queryKey: ['replay-job', replayJobId],
    queryFn: () => fetchReplayJob(replayJobId!),
    enabled: !!replayJobId,
    refetchInterval: ({ state }) =>
      state.data?.status === 'completed' || state.data?.status === 'failed' ? false : 2_000,
  });
  const isDone = job?.status === 'completed';
  useEffect(() => {
    if (isDone && replayConversationId) onReplayDone?.(replayConversationId);
  }, [isDone, replayConversationId]); // eslint-disable-line react-hooks/exhaustive-deps

  const failure =
    replayMutation.error?.message ??
    jobError?.message ??
    (job?.status === 'failed' ? (job.errorMessage ?? 'Replay failed') : null);
  const isRunning = replayMutation.isPending || (!!replayJobId && !isDone && !failure);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center"
      data-testid="replay-dialog"
    >
      <div className="bg-card border rounded-lg shadow-xl w-full max-w-md mx-4 p-6">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-semibold">Replay Conversation</h3>
          <button onClick={onClose} className="btn-ghost p-1 rounded-sm">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium mb-1">Model</label>
            <input
              type="text"
              value={model}
              onChange={(e) => {
                setModel(e.target.value);
              }}
              placeholder="e.g., gpt-4o, claude-sonnet-4-6"
              className="w-full border rounded-sm px-3 py-2 text-sm bg-background"
              data-testid="replay-model-input"
            />
          </div>

          <div>
            <label className="block text-sm font-medium mb-1">Provider</label>
            <input
              type="text"
              value={provider}
              onChange={(e) => {
                setProvider(e.target.value);
              }}
              placeholder="e.g., openai, anthropic"
              className="w-full border rounded-sm px-3 py-2 text-sm bg-background"
              data-testid="replay-provider-input"
            />
          </div>

          <div>
            <label className="block text-sm font-medium mb-1">Personality ID (optional)</label>
            <input
              type="text"
              value={personalityId}
              onChange={(e) => {
                setPersonalityId(e.target.value);
              }}
              placeholder="Leave empty to use original"
              className="w-full border rounded-sm px-3 py-2 text-sm bg-background"
            />
          </div>

          {failure && (
            <div role="alert" className="text-sm text-destructive" data-testid="replay-error">
              {failure}
            </div>
          )}

          {isRunning && replayJobId && (
            <div className="text-sm text-muted-foreground" data-testid="replay-running">
              The questions are being asked again. The replay opens when it is complete; if you
              close this, it goes on and is among the conversations.
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 mt-6">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm border rounded-sm hover:bg-muted/50"
          >
            {isRunning && replayJobId ? 'Close' : 'Cancel'}
          </button>
          <button
            onClick={() => {
              replayMutation.mutate();
            }}
            disabled={!model || !provider || isRunning}
            className="px-4 py-2 text-sm bg-primary text-primary-foreground rounded-sm hover:bg-primary/90 disabled:opacity-50 flex items-center gap-2"
            data-testid="replay-submit"
          >
            {isRunning ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Play className="w-4 h-4" />
            )}
            Start Replay
          </button>
        </div>
      </div>
    </div>
  );
}
