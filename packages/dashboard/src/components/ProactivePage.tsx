import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Sparkles,
  Zap,
  Inbox,
  TrendingUp,
  Clock,
  Bell,
  X,
  Pause,
  Trash2,
  ArrowRight,
  ShieldAlert,
  Loader2,
} from 'lucide-react';
import {
  fetchProactiveTriggers,
  fetchProactiveSuggestions,
  fetchProactivePatterns,
  fetchProactiveStatus,
  fetchBuiltinTriggers,
  fetchSecurityPolicy,
  disableProactiveTrigger,
  deleteProactiveTrigger,
  dismissProactiveSuggestion,
  clearExpiredSuggestions,
  convertPatternToTrigger,
  type ProactiveTriggerData,
  type ProactiveSuggestionData,
  type ProactivePatternData,
} from '../api/client';
import { ErrorNote } from './common/ErrorNote';

type Tab = 'overview' | 'triggers' | 'suggestions' | 'patterns';

/** The queries that show the triggers and the suggestions; the overview shows both. */
const TRIGGER_QUERIES = ['proactive-triggers', 'proactive-builtins', 'proactive-status'];
const SUGGESTION_QUERIES = ['proactive-suggestions', 'proactive-status'];

function useRefresh(queries: string[]) {
  const queryClient = useQueryClient();
  return () => {
    queries.forEach((key) => void queryClient.invalidateQueries({ queryKey: [key] }));
  };
}

export function ProactivePage() {
  const [activeTab, setActiveTab] = useState<Tab>('overview');
  const _queryClient = useQueryClient();

  const { data: securityPolicy, error: policyError } = useQuery({
    queryKey: ['security-policy'],
    queryFn: fetchSecurityPolicy,
    staleTime: 30000,
  });

  const proactiveEnabled = securityPolicy?.allowProactive ?? false;

  if (policyError && !securityPolicy) {
    return <ErrorNote error={policyError} prefix="Could not load the security settings" />;
  }

  if (!proactiveEnabled) {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight">Proactive Assistance</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Automated triggers, suggestions, and behavioral patterns — act before being asked
          </p>
        </div>
        <div className="card p-8 text-center">
          <ShieldAlert className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
          <h2 className="text-lg font-semibold mb-2">Proactive Assistance is Disabled</h2>
          <p className="text-muted-foreground mb-4">
            Enable <code className="text-sm bg-muted px-1.5 py-0.5 rounded-sm">allowProactive</code>{' '}
            in Security Policy to activate proactive triggers and suggestions.
          </p>
        </div>
      </div>
    );
  }

  const tabs: { key: Tab; label: string; icon: React.ReactNode }[] = [
    { key: 'overview', label: 'Overview', icon: <Sparkles className="w-4 h-4" /> },
    { key: 'triggers', label: 'Triggers', icon: <Zap className="w-4 h-4" /> },
    { key: 'suggestions', label: 'Suggestions', icon: <Inbox className="w-4 h-4" /> },
    { key: 'patterns', label: 'Patterns', icon: <TrendingUp className="w-4 h-4" /> },
  ];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl sm:text-2xl font-bold tracking-tight">Proactive Assistance</h1>
        <p className="text-sm text-muted-foreground mt-0.5">
          Automated triggers, suggestions, and behavioral patterns — act before being asked
        </p>
        <p className="text-xs text-muted-foreground mt-1">
          This server does not run triggers yet, so none can be created, enabled or tested and no
          suggestion approved. Existing triggers can be disabled and deleted, suggestions dismissed.
        </p>
      </div>

      <div className="flex gap-1 border-b overflow-x-auto scrollbar-hide">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            onClick={() => {
              setActiveTab(tab.key);
            }}
            className={`flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
              activeTab === tab.key
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {tab.icon}
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'overview' && <OverviewTab />}
      {activeTab === 'triggers' && <TriggersTab />}
      {activeTab === 'suggestions' && <SuggestionsTab />}
      {activeTab === 'patterns' && <PatternsTab />}
    </div>
  );
}

// ── Overview Tab ──────────────────────────────────────────────────────

function OverviewTab() {
  const { data: status, error: statusError } = useQuery({
    queryKey: ['proactive-status'],
    queryFn: fetchProactiveStatus,
    refetchInterval: 10000,
  });

  const { data: builtins, error: builtinsError } = useQuery({
    queryKey: ['proactive-builtins'],
    queryFn: fetchBuiltinTriggers,
  });

  const triggers = (status as any)?.triggers ?? {};
  const suggestions = (status as any)?.suggestions ?? {};
  const patterns = (status as any)?.patterns ?? {};

  return (
    <div className="space-y-6">
      <ErrorNote
        error={statusError ?? builtinsError}
        prefix="Could not load the state of the triggers"
      />
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard
          title="Active Triggers"
          value={triggers.enabled ?? '—'}
          icon={<Zap className="w-5 h-5" />}
          subtitle={`${triggers.total ?? '—'} total`}
        />
        <StatCard
          title="Pending Suggestions"
          value={suggestions.pending ?? '—'}
          icon={<Inbox className="w-5 h-5" />}
        />
        <StatCard
          title="Patterns Detected"
          value={patterns.detected ?? '—'}
          icon={<TrendingUp className="w-5 h-5" />}
        />
        <StatCard
          title="Triggers by Type"
          value={triggers.total ?? '—'}
          icon={<Clock className="w-5 h-5" />}
          subtitle={`${triggers.byType?.schedule ?? '—'} sched, ${triggers.byType?.event ?? '—'} event`}
        />
      </div>

      <div className="card">
        <div className="card-header">
          <h2 className="card-title text-base">Built-in Triggers</h2>
          <p className="card-description text-sm">
            Common proactive scenarios available to personalities
          </p>
        </div>
        <div className="card-content">
          <p className="text-xs text-muted-foreground mb-3">
            Triggers are enabled per personality via the Personality Editor. Configure which
            triggers each personality can use in its proactive settings.
          </p>
          <div className="space-y-3">
            {BUILTIN_TRIGGER_CATALOG.map((entry) => {
              const live = (builtins?.triggers ?? []).find((t) => t.id === entry.id);
              const enabled = live?.enabled ?? false;
              return (
                <div key={entry.id} className="flex gap-3 p-3 border rounded-lg">
                  <Zap
                    className={`w-4 h-4 shrink-0 mt-0.5 ${enabled ? 'text-primary' : 'text-muted-foreground'}`}
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-medium">{entry.name}</p>
                      {enabled && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded-sm bg-success/15 text-success font-medium">
                          active
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">{entry.description}</p>
                    <div className="mt-2 space-y-1 text-xs text-muted-foreground border-t pt-2">
                      <p>
                        <span className="font-medium text-foreground">When: </span>
                        {entry.when}
                      </p>
                      <p>
                        <span className="font-medium text-foreground">Produces: </span>
                        {entry.produces}
                      </p>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

const BUILTIN_TRIGGER_CATALOG: {
  id: string;
  name: string;
  description: string;
  when: string;
  produces: string;
}[] = [
  {
    id: 'dailyStandup',
    name: 'Daily Standup Reminder',
    description: 'Morning check-in to set the tone for the day.',
    when: 'Fires each morning on a configurable schedule (default 09:00 local time).',
    produces:
      'Sends a brief check-in message prompting you to outline tasks, blockers, and priorities for the day.',
  },
  {
    id: 'weeklySummary',
    name: 'Weekly Summary',
    description: 'End-of-week digest of activity and open items.',
    when: 'Fires once a week, typically Monday morning or Friday afternoon depending on personality settings.',
    produces:
      "Generates a digest of the week's activity — conversations, decisions, and open action items — so nothing falls through the cracks.",
  },
  {
    id: 'contextualFollowup',
    name: 'Contextual Follow-up',
    description: 'Resurfaces unresolved conversations before they go cold.',
    when: 'Fires when a previous conversation ended without a clear resolution or follow-up action.',
    produces:
      "Resurfaces the unfinished thread and asks whether you'd like to continue or close it out.",
  },
  {
    id: 'integrationHealthAlert',
    name: 'Integration Health Alert',
    description: 'Notifies when a connected integration becomes unreachable.',
    when: 'Fires when a connected integration (MCP server, webhook, or external tool) reports an error or becomes unreachable.',
    produces:
      "Sends an alert with the affected integration's name, the last known error, and suggested remediation steps.",
  },
  {
    id: 'securityAlertDigest',
    name: 'Security Alert Digest',
    description: 'Batches security events into a periodic summary.',
    when: 'Fires on a configurable cadence (default daily) when new security events have been recorded.',
    produces:
      'Summarises recent audit events, anomaly detections, and policy violations into a concise digest rather than individual noise.',
  },
];

// ── Triggers Tab ──────────────────────────────────────────────────────

function TriggersTab() {
  const refresh = useRefresh(TRIGGER_QUERIES);

  const { data, isLoading, error } = useQuery({
    queryKey: ['proactive-triggers'],
    queryFn: () => fetchProactiveTriggers(),
  });

  const disableMut = useMutation({
    mutationFn: disableProactiveTrigger,
    onSuccess: refresh,
  });

  const deleteMut = useMutation({
    mutationFn: deleteProactiveTrigger,
    onSuccess: refresh,
  });

  const triggers = data?.triggers ?? [];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">{triggers.length} trigger(s)</p>
      </div>

      <ErrorNote error={disableMut.error} prefix="Could not disable the trigger" />
      <ErrorNote error={deleteMut.error} prefix="Could not delete the trigger" />

      {isLoading ? (
        <div className="flex justify-center py-8">
          <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
        </div>
      ) : error ? (
        <ErrorNote error={error} prefix="Could not load the triggers" />
      ) : triggers.length === 0 ? (
        <div className="card p-8 text-center text-muted-foreground">No triggers configured.</div>
      ) : (
        <div className="space-y-2">
          {triggers.map((trigger) => (
            <TriggerRow
              key={trigger.id}
              trigger={trigger}
              onDisable={() => {
                disableMut.mutate(trigger.id);
              }}
              onDelete={() => {
                deleteMut.mutate(trigger.id);
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function TriggerRow({
  trigger,
  onDisable,
  onDelete,
}: {
  trigger: ProactiveTriggerData;
  onDisable: () => void;
  onDelete: () => void;
}) {
  const typeColors: Record<string, string> = {
    schedule: 'bg-blue-500/10 text-blue-500',
    event: 'bg-amber-500/10 text-amber-500',
    pattern: 'bg-purple-500/10 text-purple-500',
    webhook: 'bg-green-500/10 text-green-500',
    llm: 'bg-pink-500/10 text-pink-500',
  };

  return (
    <div className="card p-4 flex items-center gap-4">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span
            className={`px-2 py-0.5 rounded-sm text-[10px] font-medium ${typeColors[trigger.type] ?? 'bg-muted text-muted-foreground'}`}
          >
            {trigger.type}
          </span>
          <p className="text-sm font-medium truncate">{trigger.name}</p>
          {trigger.builtin && (
            <span className="px-1.5 py-0.5 rounded-sm text-[10px] bg-muted text-muted-foreground">
              built-in
            </span>
          )}
        </div>
        {trigger.description && (
          <p className="text-xs text-muted-foreground mt-1 truncate">{trigger.description}</p>
        )}
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        {trigger.enabled && (
          <button
            onClick={onDisable}
            className="p-1.5 rounded-sm hover:bg-muted/50 text-green-500"
            title="Disable"
          >
            <Pause className="w-4 h-4" />
          </button>
        )}
        {!trigger.builtin && (
          <button
            onClick={onDelete}
            className="p-1.5 rounded-sm hover:bg-muted/50 text-destructive"
            title="Delete"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        )}
      </div>
    </div>
  );
}

// ── Suggestions Tab ───────────────────────────────────────────────────

function SuggestionsTab() {
  const [filter, setFilter] = useState<'pending' | 'all'>('pending');
  const refresh = useRefresh(SUGGESTION_QUERIES);

  const { data, isLoading, error } = useQuery({
    queryKey: ['proactive-suggestions', filter],
    queryFn: () => fetchProactiveSuggestions(filter === 'pending' ? { status: 'pending' } : {}),
    refetchInterval: 5000,
  });

  const dismissMut = useMutation({
    mutationFn: dismissProactiveSuggestion,
    onSuccess: refresh,
  });

  const clearMut = useMutation({
    mutationFn: clearExpiredSuggestions,
    onSuccess: refresh,
  });

  const suggestions = data?.suggestions ?? [];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex gap-2">
          <button
            onClick={() => {
              setFilter('pending');
            }}
            className={`px-3 py-1.5 text-xs rounded-md font-medium ${filter === 'pending' ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'}`}
          >
            Pending
          </button>
          <button
            onClick={() => {
              setFilter('all');
            }}
            className={`px-3 py-1.5 text-xs rounded-md font-medium ${filter === 'all' ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'}`}
          >
            All
          </button>
        </div>
        <button
          onClick={() => {
            clearMut.mutate();
          }}
          className="text-xs text-muted-foreground hover:text-foreground transition-colors"
        >
          Clear Expired
        </button>
      </div>

      <ErrorNote error={dismissMut.error} prefix="Could not dismiss the suggestion" />
      <ErrorNote error={clearMut.error} prefix="Could not clear the expired suggestions" />

      {isLoading ? (
        <div className="flex justify-center py-8">
          <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
        </div>
      ) : error ? (
        <ErrorNote error={error} prefix="Could not load the suggestions" />
      ) : suggestions.length === 0 ? (
        <div className="card p-8 text-center text-muted-foreground">
          No suggestions{filter === 'pending' ? ' pending' : ''}.
        </div>
      ) : (
        <div className="space-y-2">
          {suggestions.map((suggestion) => (
            <SuggestionRow
              key={suggestion.id}
              suggestion={suggestion}
              onDismiss={() => {
                dismissMut.mutate(suggestion.id);
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SuggestionRow({
  suggestion,
  onDismiss,
}: {
  suggestion: ProactiveSuggestionData;
  onDismiss: () => void;
}) {
  const statusColors: Record<string, string> = {
    pending: 'bg-amber-500/10 text-amber-500',
    approved: 'bg-blue-500/10 text-blue-500',
    executed: 'bg-green-500/10 text-green-500',
    dismissed: 'bg-muted text-muted-foreground',
    expired: 'bg-muted text-muted-foreground',
  };

  return (
    <div className="card p-4 flex items-center gap-4">
      <Bell className="w-5 h-5 text-primary shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <p className="text-sm font-medium">{suggestion.triggerName}</p>
          <span
            className={`px-2 py-0.5 rounded-sm text-[10px] font-medium ${statusColors[suggestion.status] ?? ''}`}
          >
            {suggestion.status}
          </span>
        </div>
        <p className="text-xs text-muted-foreground mt-0.5">
          {(suggestion.action as any)?.content ??
            // Suggestions from the Rust gateway carry no `action` payload.
            (suggestion.action ? JSON.stringify(suggestion.action).slice(0, 100) : '')}
        </p>
        <p className="text-[10px] text-muted-foreground mt-1">
          {new Date(suggestion.suggestedAt).toLocaleString()}
        </p>
      </div>
      {suggestion.status === 'pending' && (
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            onClick={onDismiss}
            className="p-1.5 rounded-sm hover:bg-muted/50 text-muted-foreground"
            title="Dismiss"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );
}

// ── Patterns Tab ──────────────────────────────────────────────────────

function PatternsTab() {
  const queryClient = useQueryClient();

  const { data, isLoading, error } = useQuery({
    queryKey: ['proactive-patterns'],
    queryFn: fetchProactivePatterns,
  });

  const convertMut = useMutation({
    mutationFn: convertPatternToTrigger,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['proactive-triggers'] });
      void queryClient.invalidateQueries({ queryKey: ['proactive-patterns'] });
    },
  });

  const patterns = data?.patterns ?? [];

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Patterns are recurring actions found in your interaction history. This server does not look
        for them yet.
      </p>

      <ErrorNote error={convertMut.error} prefix="Could not convert the pattern" />

      {isLoading ? (
        <div className="flex justify-center py-8">
          <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
        </div>
      ) : error ? (
        <ErrorNote error={error} prefix="Could not load the patterns" />
      ) : patterns.length === 0 ? (
        <div className="card p-8 text-center text-muted-foreground">No patterns detected.</div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {patterns.map((pattern) => (
            <PatternCard
              key={pattern.id}
              pattern={pattern}
              onConvert={() => {
                convertMut.mutate(pattern.id);
              }}
              converting={convertMut.isPending}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function PatternCard({
  pattern,
  onConvert,
  converting,
}: {
  pattern: ProactivePatternData;
  onConvert: () => void;
  converting: boolean;
}) {
  const typeIcons: Record<string, React.ReactNode> = {
    temporal: <Clock className="w-5 h-5 text-blue-500" />,
    sequential: <ArrowRight className="w-5 h-5 text-purple-500" />,
    contextual: <TrendingUp className="w-5 h-5 text-amber-500" />,
  };

  return (
    <div className="card p-4">
      <div className="flex items-start gap-3">
        <div className="p-2 bg-muted rounded-lg">
          {typeIcons[pattern.type] ?? <TrendingUp className="w-5 h-5" />}
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">{pattern.description}</p>
          <div className="flex items-center gap-3 mt-2 text-xs text-muted-foreground">
            <span>{pattern.occurrences} occurrences</span>
            <span>{(pattern.confidence * 100).toFixed(0)}% confidence</span>
          </div>
        </div>
      </div>
      <div className="mt-3 pt-3 border-t flex justify-end">
        <button
          onClick={onConvert}
          disabled={converting}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-primary text-primary-foreground rounded-md hover:bg-primary/90 transition-colors disabled:opacity-50"
        >
          <Zap className="w-3 h-3" />
          Convert to Trigger
        </button>
      </div>
    </div>
  );
}

// ── Shared Components ─────────────────────────────────────────────────

function StatCard({
  title,
  value,
  icon,
  subtitle,
}: {
  title: string;
  value: string | number;
  icon: React.ReactNode;
  subtitle?: string;
}) {
  return (
    <div className="card p-4">
      <div className="flex items-start justify-between">
        <div>
          <p className="text-xs text-muted-foreground">{title}</p>
          <p className="text-2xl font-bold mt-1">{value}</p>
          {subtitle && <p className="text-xs text-muted-foreground mt-1">{subtitle}</p>}
        </div>
        <div className="p-2 bg-primary/10 rounded-lg text-primary">{icon}</div>
      </div>
    </div>
  );
}
