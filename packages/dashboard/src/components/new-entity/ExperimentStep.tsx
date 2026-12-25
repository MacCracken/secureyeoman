import { ChevronDown } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { createExperiment } from '../../api/client';
import { ErrorNote } from '../common/ErrorNote';
import type { WizardState } from './useWizardState';

interface ExperimentStepProps {
  experiment: WizardState['experiment'];
  setExperiment: WizardState['setExperiment'];
  goBack: () => void;
  handleClose: () => void;
}

export function ExperimentStep({
  experiment,
  setExperiment,
  goBack,
  handleClose,
}: ExperimentStepProps) {
  const queryClient = useQueryClient();
  const createMut = useMutation({
    mutationFn: createExperiment,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['experiments'] });
      handleClose();
    },
  });

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <button onClick={goBack} className="btn-ghost p-1 rounded-sm" aria-label="Go back">
          <ChevronDown className="w-4 h-4 rotate-90" />
        </button>
        <h3 className="text-lg font-semibold">New Experiment</h3>
      </div>
      <div>
        <label className="block text-sm font-medium mb-1">Name *</label>
        <input
          type="text"
          value={experiment.name}
          onChange={(e) => {
            setExperiment({ ...experiment, name: e.target.value });
          }}
          className="w-full px-3 py-2 rounded-sm border bg-background"
          placeholder="e.g., New Voice UI"
        />
      </div>
      <div>
        <label className="block text-sm font-medium mb-1">Description</label>
        <input
          type="text"
          value={experiment.description}
          onChange={(e) => {
            setExperiment({ ...experiment, description: e.target.value });
          }}
          className="w-full px-3 py-2 rounded-sm border bg-background"
          placeholder="What you're testing"
        />
      </div>
      <p className="text-xs text-muted-foreground">
        Creates an experiment with Control and Variant A variants (50% traffic each).
      </p>
      <ErrorNote error={createMut.error} />
      <div className="flex justify-end gap-2 pt-2">
        <button onClick={handleClose} className="btn btn-ghost">
          Cancel
        </button>
        <button
          disabled={!experiment.name.trim() || createMut.isPending}
          className="btn btn-ghost"
          onClick={() => {
            createMut.mutate({
              name: experiment.name.trim(),
              description: experiment.description.trim(),
              variants: [
                { name: 'Control', config: {}, trafficPercent: 50 },
                { name: 'Variant A', config: {}, trafficPercent: 50 },
              ],
            });
          }}
        >
          Create
        </button>
      </div>
    </div>
  );
}
