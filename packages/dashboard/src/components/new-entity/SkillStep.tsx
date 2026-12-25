import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createSkill, fetchPersonalities } from '../../api/client';
import { ErrorNote } from '../common/ErrorNote';
import type { WizardState } from './useWizardState';

interface SkillStepProps {
  skill: WizardState['skill'];
  setSkill: WizardState['setSkill'];
  goBack: () => void;
  handleClose: () => void;
}

export function SkillStep({ skill, setSkill, goBack, handleClose }: SkillStepProps) {
  const queryClient = useQueryClient();
  const [personalityId, setPersonalityId] = useState('');
  const { data: personalities } = useQuery({
    queryKey: ['personalities'],
    queryFn: fetchPersonalities,
  });
  const createMut = useMutation({
    mutationFn: createSkill,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['skills'] });
      handleClose();
    },
  });

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <button onClick={goBack} className="btn-ghost p-1 rounded-sm" aria-label="Go back">
          <ChevronDown className="w-4 h-4 rotate-90" />
        </button>
        <h3 className="text-lg font-semibold">New Skill</h3>
      </div>
      <div>
        <label className="block text-sm font-medium mb-1">Name *</label>
        <input
          type="text"
          value={skill.name}
          onChange={(e) => {
            setSkill({ ...skill, name: e.target.value });
          }}
          className="w-full px-3 py-2 rounded-sm border bg-background"
          placeholder="e.g., Git Helper"
        />
      </div>
      <div>
        <label className="block text-sm font-medium mb-1">Description</label>
        <input
          type="text"
          value={skill.description}
          onChange={(e) => {
            setSkill({ ...skill, description: e.target.value });
          }}
          className="w-full px-3 py-2 rounded-sm border bg-background"
          placeholder="What this skill does"
        />
      </div>
      <div>
        <label className="block text-sm font-medium mb-1">Trigger</label>
        <input
          type="text"
          value={skill.trigger}
          onChange={(e) => {
            setSkill({ ...skill, trigger: e.target.value });
          }}
          className="w-full px-3 py-2 rounded-sm border bg-background"
          placeholder="e.g., /git or on_push"
        />
      </div>
      <div>
        <label className="block text-sm font-medium mb-1">Action *</label>
        <textarea
          value={skill.action}
          onChange={(e) => {
            setSkill({ ...skill, action: e.target.value });
          }}
          className="w-full px-3 py-2 rounded-sm border bg-background font-mono text-sm"
          rows={3}
          placeholder="What the skill does..."
        />
      </div>
      <div>
        <label className="block text-sm font-medium mb-1" htmlFor="new-skill-personality">
          Personality
        </label>
        <select
          id="new-skill-personality"
          value={personalityId}
          onChange={(e) => {
            setPersonalityId(e.target.value);
          }}
          className="w-full px-3 py-2 rounded-sm border bg-background"
        >
          <option value="">Global (all personalities)</option>
          {personalities?.personalities.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>
      <ErrorNote error={createMut.error} />
      <div className="flex justify-end gap-2 pt-2">
        <button onClick={handleClose} className="btn btn-ghost">
          Cancel
        </button>
        <button
          disabled={!skill.name.trim() || !skill.action.trim() || createMut.isPending}
          className="btn btn-ghost"
          onClick={() => {
            const trigger = skill.trigger.trim();
            createMut.mutate({
              name: skill.name.trim(),
              description: skill.description.trim(),
              instructions: skill.action,
              triggerPatterns: trigger ? [trigger] : [],
              enabled: true,
              source: 'user',
              personalityId: personalityId || null,
            });
          }}
        >
          Create
        </button>
      </div>
    </div>
  );
}
