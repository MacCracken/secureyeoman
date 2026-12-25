import { ChevronDown } from 'lucide-react';
import { useMutation } from '@tanstack/react-query';
import { createRole } from '../../api/client';
import { ErrorNote } from '../common/ErrorNote';
import type { WizardState } from './useWizardState';

interface CustomRoleStepProps {
  customRole: WizardState['customRole'];
  setCustomRole: WizardState['setCustomRole'];
  goBack: () => void;
  handleClose: () => void;
  navigateTo: (path: string) => void;
}

export function CustomRoleStep({
  customRole,
  setCustomRole,
  goBack,
  handleClose,
  navigateTo,
}: CustomRoleStepProps) {
  const createMut = useMutation({
    mutationFn: createRole,
    onSuccess: () => {
      // It grants nothing until it gets permissions, which is done there.
      navigateTo('/roles');
    },
  });

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <button onClick={goBack} className="btn-ghost p-1 rounded-sm" aria-label="Go back">
          <ChevronDown className="w-4 h-4 rotate-90" />
        </button>
        <h3 className="text-lg font-semibold">New Custom Role</h3>
      </div>
      <div>
        <label className="block text-sm font-medium mb-1">Role Name *</label>
        <input
          type="text"
          value={customRole.name}
          onChange={(e) => {
            setCustomRole({ ...customRole, name: e.target.value });
          }}
          className="w-full px-3 py-2 rounded-sm border bg-background"
          placeholder="e.g., Data Analyst"
        />
      </div>
      <div>
        <label className="block text-sm font-medium mb-1">Description</label>
        <input
          type="text"
          value={customRole.description}
          onChange={(e) => {
            setCustomRole({ ...customRole, description: e.target.value });
          }}
          className="w-full px-3 py-2 rounded-sm border bg-background"
          placeholder="Role purpose and capabilities"
        />
      </div>
      <p className="text-xs text-muted-foreground">
        Creates the role without permissions and opens the role settings, where you assign them.
      </p>
      <ErrorNote error={createMut.error} />
      <div className="flex justify-end gap-2 pt-2">
        <button onClick={handleClose} className="btn btn-ghost">
          Cancel
        </button>
        <button
          disabled={!customRole.name.trim() || createMut.isPending}
          className="btn btn-ghost"
          onClick={() => {
            createMut.mutate({
              name: customRole.name.trim(),
              description: customRole.description.trim(),
              permissions: [],
            });
          }}
        >
          Create
        </button>
      </div>
    </div>
  );
}
