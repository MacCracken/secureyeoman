import { ChevronDown } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { createAgentProfile } from '../../api/client';
import { ErrorNote } from '../common/ErrorNote';
import type { WizardState } from './useWizardState';

interface SubAgentStepProps {
  subAgent: WizardState['subAgent'];
  setSubAgent: WizardState['setSubAgent'];
  goBack: () => void;
  handleClose: () => void;
}

export function SubAgentStep({ subAgent, setSubAgent, goBack, handleClose }: SubAgentStepProps) {
  const queryClient = useQueryClient();
  const createMut = useMutation({
    mutationFn: createAgentProfile,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['agentProfiles'] });
      handleClose();
    },
  });

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <button onClick={goBack} className="btn-ghost p-1 rounded-sm" aria-label="Go back">
          <ChevronDown className="w-4 h-4 rotate-90" />
        </button>
        <h3 className="text-lg font-semibold">New Sub-Agent</h3>
      </div>
      <div>
        <label className="block text-sm font-medium mb-1">Name *</label>
        <input
          type="text"
          value={subAgent.name}
          onChange={(e) => {
            setSubAgent({ ...subAgent, name: e.target.value });
          }}
          className="w-full px-3 py-2 rounded-sm border bg-background"
          placeholder="e.g., Research Agent"
        />
      </div>
      <div>
        <label className="block text-sm font-medium mb-1">Description</label>
        <input
          type="text"
          value={subAgent.description}
          onChange={(e) => {
            setSubAgent({ ...subAgent, description: e.target.value });
          }}
          className="w-full px-3 py-2 rounded-sm border bg-background"
          placeholder="What this agent specialises in"
        />
      </div>
      <div>
        <label className="block text-sm font-medium mb-1">System Prompt *</label>
        <textarea
          value={subAgent.systemPrompt}
          onChange={(e) => {
            setSubAgent({ ...subAgent, systemPrompt: e.target.value });
          }}
          className="w-full px-3 py-2 rounded-sm border bg-background text-sm"
          rows={3}
          placeholder="You are a..."
        />
      </div>
      <p className="text-xs text-muted-foreground">
        Creates an agent profile with all tools and the default token budget.
      </p>
      <ErrorNote error={createMut.error} />
      <div className="flex justify-end gap-2 pt-2">
        <button onClick={handleClose} className="btn btn-ghost">
          Cancel
        </button>
        <button
          disabled={!subAgent.name.trim() || !subAgent.systemPrompt.trim() || createMut.isPending}
          className="btn btn-ghost"
          onClick={() => {
            createMut.mutate({
              name: subAgent.name.trim(),
              description: subAgent.description.trim(),
              systemPrompt: subAgent.systemPrompt,
            });
          }}
        >
          Create
        </button>
      </div>
    </div>
  );
}
