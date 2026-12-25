/**
 * ObjectivesEditor — Editable list of department objectives with inline editing,
 * priority badges, add/delete controls.
 */

import { useState } from 'react';
import { Plus, X, Target } from 'lucide-react';

// ─── Types ───────────────────────────────────────────────────────────────────

type Priority = 'high' | 'medium' | 'low';

interface Objective {
  title: string;
  description?: string;
  priority: Priority;
}

interface ObjectivesEditorProps {
  objectives: Objective[];
  /** Saves the whole list. A rejection keeps the editor open and shows its message. */
  onChange: (objectives: Objective[]) => Promise<unknown>;
}

// ─── Constants ───────────────────────────────────────────────────────────────

const PRIORITY_BADGE: Record<Priority, string> = {
  high: 'bg-red-100 text-red-700 border-red-200',
  medium: 'bg-yellow-100 text-yellow-700 border-yellow-200',
  low: 'bg-green-100 text-green-700 border-green-200',
};

const PRIORITY_OPTIONS: Priority[] = ['high', 'medium', 'low'];

// ─── Component ───────────────────────────────────────────────────────────────

export function ObjectivesEditor({ objectives, onChange }: ObjectivesEditorProps) {
  // What is typed stays here until Done: the server refuses an objective without a title, and
  // saving every keystroke lets an older answer overwrite newer text.
  const [draft, setDraft] = useState<{ index: number; objective: Objective } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isNew = draft?.index === objectives.length;
  const rows = isNew ? [...objectives, draft.objective] : objectives;

  async function save(updated: Objective[]) {
    setSaving(true);
    setError(null);
    try {
      await onChange(updated);
      setDraft(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The objectives could not be saved');
    } finally {
      setSaving(false);
    }
  }

  function handleAdd() {
    setDraft({
      index: objectives.length,
      objective: { title: '', description: '', priority: 'medium' },
    });
  }

  function handleDone() {
    if (!draft) return;
    const objective = { ...draft.objective, title: draft.objective.title.trim() };
    void save(rows.map((obj, i) => (i === draft.index ? objective : obj)));
  }

  function handleCancel() {
    setDraft(null);
    setError(null);
  }

  function handleDelete(index: number) {
    if (isNew && index === draft.index) handleCancel();
    else void save(objectives.filter((_, i) => i !== index));
  }

  function handleUpdate(field: keyof Objective, value: string) {
    setDraft((prev) => prev && { ...prev, objective: { ...prev.objective, [field]: value } });
  }

  return (
    <div className="space-y-3" data-testid="objectives-editor">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Target className="w-4 h-4 text-muted-foreground" />
          <h4 className="text-sm font-semibold">Objectives</h4>
          <span className="text-xs text-muted-foreground">({objectives.length})</span>
        </div>
        <button
          className="flex items-center gap-1 px-2 py-1 text-xs font-medium text-primary hover:bg-primary/10 rounded-sm transition-colors disabled:opacity-50"
          onClick={handleAdd}
          disabled={draft !== null || saving}
        >
          <Plus className="w-3.5 h-3.5" />
          Add
        </button>
      </div>

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      {/* Empty state */}
      {rows.length === 0 && (
        <div className="text-center py-6 text-muted-foreground">
          <p className="text-sm">No objectives defined. Click Add to create one.</p>
        </div>
      )}

      {/* Objectives list */}
      <div className="space-y-2">
        {rows.map((obj, index) => {
          const isEditing = draft?.index === index;

          return (
            <div key={index} className="border border-border rounded-lg bg-base-100 px-3 py-2">
              {isEditing ? (
                /* ─── Editing mode ─── */
                <div className="space-y-2">
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      className="flex-1 text-sm border border-border rounded-sm px-2 py-1 bg-transparent focus:outline-hidden focus:ring-1 focus:ring-primary"
                      placeholder="Objective title"
                      value={draft.objective.title}
                      maxLength={200}
                      onChange={(e) => {
                        handleUpdate('title', e.target.value);
                      }}
                      // eslint-disable-next-line jsx-a11y/no-autofocus
                      autoFocus
                    />
                    <select
                      className="text-xs border border-border rounded-sm px-2 py-1 bg-transparent focus:outline-hidden focus:ring-1 focus:ring-primary"
                      value={draft.objective.priority}
                      onChange={(e) => {
                        handleUpdate('priority', e.target.value);
                      }}
                    >
                      {PRIORITY_OPTIONS.map((p) => (
                        <option key={p} value={p}>
                          {p.charAt(0).toUpperCase() + p.slice(1)}
                        </option>
                      ))}
                    </select>
                    <button
                      className="text-red-500 hover:text-red-700 transition-colors p-0.5 disabled:opacity-50"
                      onClick={() => {
                        handleDelete(index);
                      }}
                      disabled={saving}
                      title="Delete objective"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                  <textarea
                    className="w-full text-xs border border-border rounded-sm px-2 py-1 bg-transparent focus:outline-hidden focus:ring-1 focus:ring-primary resize-none"
                    placeholder="Description (optional)"
                    rows={2}
                    value={draft.objective.description ?? ''}
                    onChange={(e) => {
                      handleUpdate('description', e.target.value);
                    }}
                  />
                  <div className="flex gap-3">
                    <button
                      className="text-xs text-primary hover:underline disabled:opacity-50"
                      onClick={handleDone}
                      disabled={!draft.objective.title.trim() || saving}
                    >
                      Done
                    </button>
                    <button
                      className="text-xs text-muted-foreground hover:underline"
                      onClick={handleCancel}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                /* ─── View mode ─── */
                <div
                  className="flex items-center gap-2 cursor-pointer group"
                  onClick={() => {
                    // Not while another objective is open: its text would be lost.
                    if (!draft) setDraft({ index, objective: obj });
                  }}
                >
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium truncate">
                        {obj.title || '(untitled)'}
                      </span>
                      <span
                        className={`inline-flex px-1.5 py-0.5 rounded-sm text-xs font-medium border ${PRIORITY_BADGE[obj.priority]}`}
                      >
                        {obj.priority}
                      </span>
                    </div>
                    {obj.description && (
                      <p className="text-xs text-muted-foreground mt-0.5 truncate">
                        {obj.description}
                      </p>
                    )}
                  </div>
                  <button
                    className="text-red-500 hover:text-red-700 opacity-0 group-hover:opacity-100 group-hover:disabled:opacity-50 transition-opacity p-0.5"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDelete(index);
                    }}
                    // Every save sends the whole list and closes the open objective
                    disabled={draft !== null || saving}
                    title="Delete objective"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
