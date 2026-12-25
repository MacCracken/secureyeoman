import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Bell, Plus, Trash2, ToggleRight, ChevronDown, ChevronUp } from 'lucide-react';
import { listAlertRules, patchAlertRule, deleteAlertRule } from '../../api/client';
import type { AlertRule, AlertChannel } from '../../types';
import { ErrorNote } from '../common/ErrorNote';

// ── Toast helper ────────────────────────────────────────────────────────────

function Toast({ message, type }: { message: string; type: 'success' | 'error' }) {
  const bg = type === 'success' ? 'bg-green-500' : 'bg-red-500';
  return (
    <div
      className={`fixed bottom-4 right-4 z-50 px-4 py-2 rounded-md text-white text-sm shadow-lg ${bg}`}
    >
      {message}
    </div>
  );
}

// ── Channel badges ──────────────────────────────────────────────────────────

const CHANNEL_COLORS: Record<string, string> = {
  slack: 'bg-emerald-100 text-emerald-700',
  pagerduty: 'bg-green-100 text-green-700',
  opsgenie: 'bg-orange-100 text-orange-700',
  webhook: 'bg-blue-100 text-blue-700',
  ntfy: 'bg-purple-100 text-purple-700',
};

function ChannelBadge({ type }: { type: string }) {
  return (
    <span
      className={`px-2 py-0.5 rounded-sm text-xs font-medium ${CHANNEL_COLORS[type] ?? 'bg-muted text-muted-foreground'}`}
    >
      {type}
    </span>
  );
}

// ── Operator labels ─────────────────────────────────────────────────────────

const OPERATOR_LABELS: Record<string, string> = {
  gt: '>',
  lt: '<',
  gte: '≥',
  lte: '≤',
  eq: '=',
};

// ── Edit Form ────────────────────────────────────────────────────────

interface RuleFormState {
  name: string;
  description: string;
  metricPath: string;
  operator: AlertRule['operator'];
  threshold: string;
  cooldownSeconds: string;
  channels: AlertChannel[];
}

function RuleForm({
  initial,
  onSave,
  onCancel,
  saving,
  error,
}: {
  initial: RuleFormState;
  onSave: (data: RuleFormState) => void;
  onCancel: () => void;
  saving: boolean;
  error: Error | null;
}) {
  const [form, setForm] = useState(initial);

  const set = (k: keyof RuleFormState, v: unknown) => {
    setForm((f) => ({ ...f, [k]: v }));
  };

  const addChannel = () => {
    setForm((f) => ({ ...f, channels: [...f.channels, { type: 'webhook' as const }] }));
  };

  const removeChannel = (i: number) => {
    setForm((f) => ({ ...f, channels: f.channels.filter((_, idx) => idx !== i) }));
  };

  const updateChannel = (i: number, patch: Partial<AlertChannel>) => {
    setForm((f) => ({
      ...f,
      channels: f.channels.map((c, idx) => (idx === i ? { ...c, ...patch } : c)),
    }));
  };

  return (
    <div className="space-y-4 border rounded-lg p-4 bg-muted/30">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="text-xs font-medium text-muted-foreground">Name *</label>
          <input
            className="mt-1 w-full px-3 py-1.5 rounded-sm border bg-background text-sm"
            value={form.name}
            onChange={(e) => {
              set('name', e.target.value);
            }}
            placeholder="High rate-limit hits"
          />
        </div>
        <div>
          <label className="text-xs font-medium text-muted-foreground">
            Metric path *
            <span className="ml-1 text-xs opacity-60">(e.g. security.rateLimitHitsTotal)</span>
          </label>
          <input
            className="mt-1 w-full px-3 py-1.5 rounded-sm border bg-background text-sm font-mono"
            value={form.metricPath}
            onChange={(e) => {
              set('metricPath', e.target.value);
            }}
            placeholder="security.rateLimitHitsTotal"
          />
        </div>
        <div>
          <label className="text-xs font-medium text-muted-foreground">Description</label>
          <input
            className="mt-1 w-full px-3 py-1.5 rounded-sm border bg-background text-sm"
            value={form.description}
            onChange={(e) => {
              set('description', e.target.value);
            }}
            placeholder="Optional description"
          />
        </div>
        <div className="flex gap-2">
          <div className="flex-none">
            <label className="text-xs font-medium text-muted-foreground">Operator</label>
            <select
              className="mt-1 w-full px-3 py-1.5 rounded-sm border bg-background text-sm"
              value={form.operator}
              onChange={(e) => {
                set('operator', e.target.value);
              }}
            >
              {Object.entries(OPERATOR_LABELS).map(([v, l]) => (
                <option key={v} value={v}>
                  {l} ({v})
                </option>
              ))}
            </select>
          </div>
          <div className="flex-1">
            <label className="text-xs font-medium text-muted-foreground">Threshold *</label>
            <input
              type="number"
              className="mt-1 w-full px-3 py-1.5 rounded-sm border bg-background text-sm"
              value={form.threshold}
              onChange={(e) => {
                set('threshold', e.target.value);
              }}
            />
          </div>
          <div className="flex-1">
            <label className="text-xs font-medium text-muted-foreground">Cooldown (s)</label>
            <input
              type="number"
              className="mt-1 w-full px-3 py-1.5 rounded-sm border bg-background text-sm"
              value={form.cooldownSeconds}
              onChange={(e) => {
                set('cooldownSeconds', e.target.value);
              }}
            />
          </div>
        </div>
      </div>

      {/* Channels */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <label className="text-xs font-medium text-muted-foreground">Channels</label>
          <button
            type="button"
            onClick={addChannel}
            className="flex items-center gap-1 text-xs text-primary hover:underline"
          >
            <Plus className="w-3 h-3" /> Add channel
          </button>
        </div>
        {form.channels.map((ch, i) => (
          <div key={i} className="flex gap-2 mb-2">
            <select
              className="px-2 py-1.5 rounded-sm border bg-background text-sm"
              value={ch.type}
              onChange={(e) => {
                updateChannel(i, { type: e.target.value as AlertChannel['type'] });
              }}
            >
              <option value="slack">Slack</option>
              <option value="pagerduty">PagerDuty</option>
              <option value="opsgenie">OpsGenie</option>
              <option value="webhook">Webhook</option>
              <option value="ntfy">ntfy</option>
            </select>
            {(ch.type === 'slack' || ch.type === 'webhook') && (
              <input
                className="flex-1 px-2 py-1.5 rounded-sm border bg-background text-sm"
                placeholder="https://..."
                value={ch.url ?? ''}
                onChange={(e) => {
                  updateChannel(i, { url: e.target.value });
                }}
              />
            )}
            {(ch.type === 'pagerduty' || ch.type === 'opsgenie') && (
              <input
                className="flex-1 px-2 py-1.5 rounded-sm border bg-background text-sm"
                placeholder="Routing / Genie key"
                value={ch.routingKey ?? ''}
                onChange={(e) => {
                  updateChannel(i, { routingKey: e.target.value });
                }}
              />
            )}
            {ch.type === 'ntfy' && (
              <>
                <input
                  className="flex-1 px-2 py-1.5 rounded-sm border bg-background text-sm"
                  placeholder="https://ntfy.sh/my-topic"
                  value={ch.url ?? ''}
                  onChange={(e) => {
                    updateChannel(i, { url: e.target.value });
                  }}
                />
                <input
                  className="w-36 px-2 py-1.5 rounded-sm border bg-background text-sm"
                  placeholder="Auth token (optional)"
                  value={ch.routingKey ?? ''}
                  onChange={(e) => {
                    updateChannel(i, { routingKey: e.target.value });
                  }}
                />
              </>
            )}
            <button
              type="button"
              onClick={() => {
                removeChannel(i);
              }}
              className="p-1.5 rounded-sm hover:bg-destructive/10 text-destructive"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
      </div>

      <ErrorNote error={error} prefix="Could not save the rule" />
      <div className="flex items-center gap-3 pt-1">
        <button
          type="button"
          onClick={() => {
            onSave(form);
          }}
          disabled={saving || !form.name || !form.metricPath}
          className="px-4 py-1.5 rounded-sm bg-primary text-primary-foreground text-sm font-medium disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Save rule'}
        </button>
        <button type="button" onClick={onCancel} className="px-4 py-1.5 rounded-sm border text-sm">
          Cancel
        </button>
      </div>
    </div>
  );
}

// ── Main Component ──────────────────────────────────────────────────────────

export function AlertRulesTab() {
  const queryClient = useQueryClient();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [toast, setToast] = useState<{
    message: string;
    type: 'success' | 'error';
  } | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const showToast = (message: string, type: 'success' | 'error') => {
    setToast({ message, type });
    setTimeout(() => {
      setToast(null);
    }, 3500);
  };

  const { data, isLoading, error } = useQuery({
    queryKey: ['alert-rules'],
    queryFn: listAlertRules,
  });

  const patchMutation = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: Partial<AlertRule> }) =>
      patchAlertRule(id, patch),
    onSuccess: (_, { id }) => {
      void queryClient.invalidateQueries({ queryKey: ['alert-rules'] });
      // Unless another one was opened for editing meanwhile
      setEditingId((open) => (open === id ? null : open));
      showToast('Rule updated', 'success');
    },
  });

  // Its own mutation: a rule that is being edited stays open
  const disableMutation = useMutation({
    mutationFn: (id: string) => patchAlertRule(id, { enabled: false }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['alert-rules'] });
      showToast('Rule updated', 'success');
    },
    onError: (e: Error) => {
      showToast(e.message, 'error');
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteAlertRule(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['alert-rules'] });
      showToast('Rule deleted', 'success');
    },
    onError: (e: Error) => {
      showToast(e.message, 'error');
    },
  });

  const rules = data?.rules ?? [];

  const handleSaveEdit = (id: string, form: RuleFormState) => {
    patchMutation.mutate({
      id,
      patch: {
        name: form.name,
        // Empty when the user has removed it
        description: form.description,
        metricPath: form.metricPath,
        operator: form.operator,
        threshold: Number(form.threshold),
        cooldownSeconds: Number(form.cooldownSeconds),
        channels: form.channels,
      },
    });
  };

  return (
    <div className="space-y-4">
      {toast && <Toast message={toast.message} type={toast.type} />}

      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Bell className="w-5 h-5" />
          <h2 className="text-base font-semibold">Alert Rules</h2>
          {rules.length > 0 && (
            <span className="text-xs text-muted-foreground">({rules.length})</span>
          )}
        </div>
      </div>

      <p className="text-xs text-muted-foreground">
        This server does not evaluate alert rules yet, so none can be created, enabled or tested.
        Rules from an earlier server can be changed, disabled and deleted.
      </p>

      {isLoading && (
        <div className="text-sm text-muted-foreground py-6 text-center">Loading rules…</div>
      )}
      <ErrorNote error={error} prefix="Failed to load alert rules" className="py-6 text-center" />

      {data && rules.length === 0 && (
        <div className="flex flex-col items-center justify-center py-16 text-muted-foreground gap-3">
          <Bell className="w-8 h-8 opacity-40" />
          <p className="text-sm">No alert rules yet.</p>
        </div>
      )}

      <div className="space-y-2">
        {rules.map((rule) => (
          <div key={rule.id} className="border rounded-lg bg-card">
            {/* Row header */}
            <div className="flex items-center gap-3 px-4 py-3">
              <button
                className="text-muted-foreground hover:text-foreground"
                onClick={() => {
                  setExpandedId(expandedId === rule.id ? null : rule.id);
                }}
              >
                {expandedId === rule.id ? (
                  <ChevronUp className="w-4 h-4" />
                ) : (
                  <ChevronDown className="w-4 h-4" />
                )}
              </button>

              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-sm truncate">{rule.name}</span>
                  {rule.channels.map((ch, i) => (
                    <ChannelBadge key={i} type={ch.type} />
                  ))}
                </div>
                <p className="text-xs text-muted-foreground font-mono mt-0.5">
                  <span>{rule.metricPath}</span> <span>{OPERATOR_LABELS[rule.operator]}</span>{' '}
                  <span>{rule.threshold}</span>
                </p>
              </div>

              <div className="flex items-center gap-1.5">
                {rule.enabled ? (
                  <button
                    onClick={() => {
                      disableMutation.mutate(rule.id);
                    }}
                    className="p-1.5 rounded-sm hover:bg-muted"
                    title="Disable"
                  >
                    <ToggleRight className="w-5 h-5 text-primary" />
                  </button>
                ) : (
                  <span className="text-xs text-muted-foreground">Disabled</span>
                )}

                {/* Delete */}
                <button
                  onClick={() => {
                    if (window.confirm(`Delete rule "${rule.name}"?`)) {
                      deleteMutation.mutate(rule.id);
                    }
                  }}
                  className="p-1.5 rounded-sm hover:bg-destructive/10 text-destructive"
                  title="Delete"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Expanded: edit form */}
            {expandedId === rule.id && (
              <div className="px-4 pb-4 border-t pt-3">
                {editingId === rule.id ? (
                  <RuleForm
                    initial={{
                      name: rule.name,
                      description: rule.description ?? '',
                      metricPath: rule.metricPath,
                      operator: rule.operator,
                      threshold: String(rule.threshold),
                      cooldownSeconds: String(rule.cooldownSeconds),
                      channels: rule.channels,
                    }}
                    onSave={(form) => {
                      handleSaveEdit(rule.id, form);
                    }}
                    onCancel={() => {
                      setEditingId(null);
                    }}
                    saving={patchMutation.isPending}
                    error={patchMutation.error}
                  />
                ) : (
                  <div className="space-y-2 text-sm">
                    {rule.description && (
                      <p className="text-muted-foreground">{rule.description}</p>
                    )}
                    <p>
                      <span className="text-muted-foreground">Cooldown:</span>{' '}
                      {rule.cooldownSeconds}s
                    </p>
                    {rule.lastFiredAt && (
                      <p>
                        <span className="text-muted-foreground">Last fired:</span>{' '}
                        {new Date(rule.lastFiredAt).toLocaleString()}
                      </p>
                    )}
                    <button
                      onClick={() => {
                        patchMutation.reset();
                        setEditingId(rule.id);
                      }}
                      className="px-3 py-1.5 rounded-sm border text-sm hover:bg-muted"
                    >
                      Edit
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
