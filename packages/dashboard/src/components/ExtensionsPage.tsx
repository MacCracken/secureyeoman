import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Puzzle,
  Loader2,
  Plus,
  Trash2,
  Webhook,
  Anchor,
  ToggleLeft,
  ToggleRight,
  X,
  Bug,
  CheckCircle2,
  AlertCircle,
  FlaskConical,
  Clock,
  RefreshCw,
} from 'lucide-react';
import {
  fetchExtensions,
  registerExtension,
  removeExtension,
  fetchExtensionHooks,
  registerExtensionHook,
  removeExtensionHook,
  fetchExtensionWebhooks,
  registerExtensionWebhook,
  removeExtensionWebhook,
  fetchExtensionConfig,
  fetchSecurityPolicy,
  fetchHookExecutionLog,
} from '../api/client';
import { ErrorNote } from './common/ErrorNote';

type TabId = 'extensions' | 'hooks' | 'webhooks' | 'debugger';

export function ExtensionsPage() {
  const [activeTab, setActiveTab] = useState<TabId>('extensions');

  const { data: configData } = useQuery({
    queryKey: ['extensionConfig'],
    queryFn: fetchExtensionConfig,
  });

  const {
    data: securityPolicy,
    error: policyError,
    isPending: policyPending,
  } = useQuery({
    queryKey: ['security-policy'],
    queryFn: fetchSecurityPolicy,
    staleTime: 30000,
  });

  const enabled = configData?.config?.enabled === true || securityPolicy?.allowExtensions === true;

  if (policyError && !enabled) {
    return <ErrorNote error={policyError} prefix="Could not load the security settings" />;
  }

  // Not known yet, so not to be called turned off
  if (policyPending && !enabled) {
    return (
      <div className="flex justify-center p-8" role="status" aria-label="Loading">
        <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!enabled) {
    return (
      <div className="space-y-4">
        <h1 className="text-xl sm:text-2xl font-bold tracking-tight">Extensions</h1>
        <div className="card p-8 text-center">
          <Puzzle className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
          <h2 className="text-lg font-semibold mb-2">Extensions Not Enabled</h2>
          <p className="text-muted-foreground text-sm">
            Turn on Lifecycle Extensions in Settings → Security to use this page.
          </p>
        </div>
      </div>
    );
  }

  const tabs: { id: TabId; label: string }[] = [
    { id: 'extensions', label: 'Extensions' },
    { id: 'hooks', label: 'Hooks' },
    { id: 'webhooks', label: 'Webhooks' },
    { id: 'debugger', label: 'Debugger' },
  ];

  return (
    <div className="space-y-4">
      <h1 className="text-xl sm:text-2xl font-bold tracking-tight">Extensions</h1>

      <p className="text-xs text-muted-foreground">
        This server stores extensions, hooks and webhooks, but does not run them yet, nor does it
        search for extensions: register them here.
      </p>

      {/* Tabs */}
      <div className="flex gap-1 border-b border-border overflow-x-auto scrollbar-hide">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            onClick={() => {
              setActiveTab(tab.id);
            }}
            className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
              activeTab === tab.id
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'extensions' && <ExtensionsTab />}
      {activeTab === 'hooks' && <HooksTab />}
      {activeTab === 'webhooks' && <WebhooksTab />}
      {activeTab === 'debugger' && <DebuggerTab />}
    </div>
  );
}

// ── Extensions Tab ───────────────────────────────────────────────

function ExtensionsTab() {
  const queryClient = useQueryClient();
  const [showRegister, setShowRegister] = useState(false);
  const [extId, setExtId] = useState('');
  const [extName, setExtName] = useState('');
  const [extVersion, setExtVersion] = useState('1.0.0');
  const [extHooksText, setExtHooksText] = useState('');
  const [extError, setExtError] = useState('');

  const { data, isLoading, error } = useQuery({
    queryKey: ['extensions'],
    queryFn: fetchExtensions,
  });

  const removeMut = useMutation({
    mutationFn: removeExtension,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['extensions'] });
      // Its hooks go with it
      void queryClient.invalidateQueries({ queryKey: ['extensionHooks'] });
    },
  });

  const registerMut = useMutation({
    mutationFn: registerExtension,
    onSuccess: () => {
      setExtId('');
      setExtName('');
      setExtVersion('1.0.0');
      setExtHooksText('');
      setExtError('');
      setShowRegister(false);
      void queryClient.invalidateQueries({ queryKey: ['extensions'] });
      // The server registers the hooks it declares
      void queryClient.invalidateQueries({ queryKey: ['extensionHooks'] });
    },
    onError: (err) => {
      setExtError(err instanceof Error ? err.message : 'Registration failed');
    },
  });

  const extensions = data?.extensions ?? [];

  const clearExtForm = () => {
    setExtId('');
    setExtName('');
    setExtVersion('1.0.0');
    setExtHooksText('');
    setExtError('');
  };

  const handleRegister = () => {
    const hooks = extHooksText
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => {
        const parts = line.split(',').map((p) => p.trim());
        return {
          point: parts[0] || '',
          semantics: parts[1] || 'observe',
          priority: parts[2] ? parseInt(parts[2], 10) : undefined,
        };
      });
    setExtError('');
    registerMut.mutate({ id: extId, name: extName, version: extVersion, hooks });
  };

  if (isLoading) {
    return (
      <div className="flex justify-center py-8">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <button
          onClick={() => {
            setShowRegister(!showRegister);
          }}
          className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium border rounded-lg hover:bg-muted/50 transition-colors"
        >
          <Plus className="w-3.5 h-3.5" />
          Register Extension
        </button>
      </div>

      {showRegister && (
        <div className="card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="font-medium text-sm">Register Extension</span>
            <button
              onClick={() => {
                setShowRegister(false);
                clearExtForm();
              }}
              className="btn-ghost p-1 rounded-sm"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Extension ID</label>
            <input
              value={extId}
              onChange={(e) => {
                setExtId(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm"
              placeholder="e.g. my-extension"
            />
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Name</label>
            <input
              value={extName}
              onChange={(e) => {
                setExtName(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm"
              placeholder="My Extension"
            />
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Version</label>
            <input
              value={extVersion}
              onChange={(e) => {
                setExtVersion(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm"
              placeholder="1.0.0"
            />
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">
              Hooks (one per line: point, semantics, priority)
            </label>
            <textarea
              value={extHooksText}
              onChange={(e) => {
                setExtHooksText(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm min-h-[80px] resize-y font-mono"
              placeholder={'pre-chat, observe, 10\npost-task, transform, 20'}
            />
          </div>
          {extError && <p className="text-xs text-destructive">{extError}</p>}
          <button
            className="btn btn-ghost"
            disabled={!extId.trim() || !extName.trim() || registerMut.isPending}
            onClick={handleRegister}
          >
            {registerMut.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Register'}
          </button>
        </div>
      )}

      <ErrorNote error={removeMut.error} prefix="Could not remove the extension" />
      <ErrorNote error={error} prefix="Could not load the extensions" />

      {data && extensions.length === 0 && (
        <div className="card p-8 text-center">
          <p className="text-muted-foreground text-sm">No extensions registered</p>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {extensions.map((ext) => (
          <div key={ext.id} className="card p-4">
            <div className="flex items-start justify-between gap-2 mb-2">
              <div className="flex items-center gap-2">
                <Puzzle className="w-4 h-4 text-primary" />
                <span className="text-sm font-semibold">{ext.name}</span>
                <span className="text-xs text-muted-foreground">v{ext.version}</span>
              </div>
              <div className="flex items-center gap-1">
                {ext.enabled ? (
                  <ToggleRight className="w-4 h-4 text-green-500" />
                ) : (
                  <ToggleLeft className="w-4 h-4 text-muted-foreground" />
                )}
                <button
                  onClick={() => {
                    removeMut.mutate(ext.id);
                  }}
                  className="btn-ghost p-1 rounded-sm text-destructive hover:bg-destructive/10"
                  title="Remove extension"
                  aria-label="Remove extension"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <span>ID: {ext.id}</span>
              <span>{new Date(ext.createdAt).toLocaleDateString()}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Hooks Tab ────────────────────────────────────────────────────

function HooksTab() {
  const queryClient = useQueryClient();
  const [showRegister, setShowRegister] = useState(false);
  const [hookExtId, setHookExtId] = useState('');
  const [hookPoint, setHookPoint] = useState('');
  const [hookSemantics, setHookSemantics] = useState('observe');
  const [hookPriority, setHookPriority] = useState(10);
  const [hookError, setHookError] = useState('');

  const { data, isLoading, error } = useQuery({
    queryKey: ['extensionHooks'],
    queryFn: fetchExtensionHooks,
  });

  const { data: extData, error: extensionsError } = useQuery({
    queryKey: ['extensions'],
    queryFn: fetchExtensions,
  });

  const extensions = extData?.extensions ?? [];

  const removeMut = useMutation({
    mutationFn: removeExtensionHook,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['extensionHooks'] });
    },
  });

  const registerMut = useMutation({
    mutationFn: registerExtensionHook,
    onSuccess: () => {
      setHookExtId('');
      setHookPoint('');
      setHookSemantics('observe');
      setHookPriority(10);
      setHookError('');
      setShowRegister(false);
      void queryClient.invalidateQueries({ queryKey: ['extensionHooks'] });
    },
    onError: (err) => {
      setHookError(err instanceof Error ? err.message : 'Registration failed');
    },
  });

  const hooks = data?.hooks ?? [];

  const clearHookForm = () => {
    setHookExtId('');
    setHookPoint('');
    setHookSemantics('observe');
    setHookPriority(10);
    setHookError('');
  };

  if (isLoading) {
    return (
      <div className="flex justify-center py-8">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const SEMANTICS_COLORS: Record<string, string> = {
    observe: 'bg-blue-500/10 text-blue-500 border-blue-500/20',
    transform: 'bg-purple-500/10 text-purple-500 border-purple-500/20',
    veto: 'bg-red-500/10 text-red-500 border-red-500/20',
  };

  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <button
          onClick={() => {
            setShowRegister(!showRegister);
          }}
          className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium border rounded-lg hover:bg-muted/50 transition-colors"
        >
          <Plus className="w-3.5 h-3.5" />
          Register Hook
        </button>
      </div>

      {showRegister && (
        <div className="card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="font-medium text-sm">Register Hook</span>
            <button
              onClick={() => {
                setShowRegister(false);
                clearHookForm();
              }}
              className="btn-ghost p-1 rounded-sm"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Extension</label>
            <select
              value={hookExtId}
              onChange={(e) => {
                setHookExtId(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm"
            >
              <option value="">Select extension...</option>
              {extensions.map((ext) => (
                <option key={ext.id} value={ext.id}>
                  {ext.name} ({ext.id})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Hook Point</label>
            <input
              value={hookPoint}
              onChange={(e) => {
                setHookPoint(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm"
              placeholder="e.g. pre-chat, post-task, on-error"
            />
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Semantics</label>
            <select
              value={hookSemantics}
              onChange={(e) => {
                setHookSemantics(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm"
            >
              <option value="observe">observe</option>
              <option value="transform">transform</option>
              <option value="veto">veto</option>
            </select>
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Priority</label>
            <input
              type="number"
              value={hookPriority}
              onChange={(e) => {
                setHookPriority(Number(e.target.value));
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm"
              min={0}
              max={1000}
            />
          </div>
          <ErrorNote error={extensionsError} prefix="Could not load the extensions" />
          {hookError && <p className="text-xs text-destructive">{hookError}</p>}
          <button
            className="btn btn-ghost"
            disabled={!hookExtId.trim() || !hookPoint.trim() || registerMut.isPending}
            onClick={() => {
              setHookError('');
              registerMut.mutate({
                extensionId: hookExtId,
                hookPoint,
                semantics: hookSemantics,
                priority: hookPriority,
              });
            }}
          >
            {registerMut.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Register'}
          </button>
        </div>
      )}

      <ErrorNote error={removeMut.error} prefix="Could not remove the hook" />
      <ErrorNote error={error} prefix="Could not load the hooks" />

      {data && hooks.length === 0 && (
        <div className="card p-8 text-center">
          <p className="text-muted-foreground text-sm">No hooks registered</p>
        </div>
      )}

      <div className="space-y-2">
        {hooks.map((hook) => (
          <div key={hook.id} className="card p-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <Anchor className="w-4 h-4 text-primary shrink-0" />
                <span className="text-sm font-medium">{hook.hookPoint}</span>
                <span
                  className={`text-xs px-1.5 py-0.5 rounded-sm border ${SEMANTICS_COLORS[hook.semantics] ?? 'bg-muted text-muted-foreground border-border'}`}
                >
                  {hook.semantics}
                </span>
                <span className="text-xs text-muted-foreground">priority: {hook.priority}</span>
                {hook.enabled ? (
                  <ToggleRight className="w-3.5 h-3.5 text-green-500" />
                ) : (
                  <ToggleLeft className="w-3.5 h-3.5 text-muted-foreground" />
                )}
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">ext: {hook.extensionId}</span>
                <button
                  onClick={() => {
                    removeMut.mutate(hook.id);
                  }}
                  className="btn-ghost p-1 rounded-sm text-destructive hover:bg-destructive/10"
                  title="Remove hook"
                  aria-label="Remove hook"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Webhooks Tab ─────────────────────────────────────────────────

function WebhooksTab() {
  const queryClient = useQueryClient();
  const [showRegister, setShowRegister] = useState(false);
  const [whUrl, setWhUrl] = useState('');
  const [whHookPointsText, setWhHookPointsText] = useState('');
  const [whSecret, setWhSecret] = useState('');
  const [whError, setWhError] = useState('');

  const { data, isLoading, error } = useQuery({
    queryKey: ['extensionWebhooks'],
    queryFn: fetchExtensionWebhooks,
  });

  const removeMut = useMutation({
    mutationFn: removeExtensionWebhook,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['extensionWebhooks'] });
    },
  });

  const registerMut = useMutation({
    mutationFn: registerExtensionWebhook,
    onSuccess: () => {
      setWhUrl('');
      setWhHookPointsText('');
      setWhSecret('');
      setWhError('');
      setShowRegister(false);
      void queryClient.invalidateQueries({ queryKey: ['extensionWebhooks'] });
    },
    onError: (err) => {
      setWhError(err instanceof Error ? err.message : 'Registration failed');
    },
  });

  const webhooks = data?.webhooks ?? [];

  const clearWhForm = () => {
    setWhUrl('');
    setWhHookPointsText('');
    setWhSecret('');
    setWhError('');
  };

  if (isLoading) {
    return (
      <div className="flex justify-center py-8">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <button
          onClick={() => {
            setShowRegister(!showRegister);
          }}
          className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium border rounded-lg hover:bg-muted/50 transition-colors"
        >
          <Plus className="w-3.5 h-3.5" />
          Register Webhook
        </button>
      </div>

      {showRegister && (
        <div className="card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="font-medium text-sm">Register Webhook</span>
            <button
              onClick={() => {
                setShowRegister(false);
                clearWhForm();
              }}
              className="btn-ghost p-1 rounded-sm"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">URL</label>
            <input
              value={whUrl}
              onChange={(e) => {
                setWhUrl(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm"
              placeholder="https://example.com/webhook"
            />
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Hook Points (comma-separated)</label>
            <input
              value={whHookPointsText}
              onChange={(e) => {
                setWhHookPointsText(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm"
              placeholder="pre-chat, post-task, on-error"
            />
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Secret (optional)</label>
            <input
              type="password"
              value={whSecret}
              onChange={(e) => {
                setWhSecret(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm"
              placeholder="Webhook signing secret"
            />
          </div>
          {whError && <p className="text-xs text-destructive">{whError}</p>}
          <button
            className="btn btn-ghost"
            disabled={!whUrl.trim() || !whHookPointsText.trim() || registerMut.isPending}
            onClick={() => {
              const hookPoints = whHookPointsText
                .split(',')
                .map((p) => p.trim())
                .filter(Boolean);
              setWhError('');
              registerMut.mutate({
                url: whUrl,
                hookPoints,
                secret: whSecret || undefined,
                enabled: true,
              });
            }}
          >
            {registerMut.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Register'}
          </button>
        </div>
      )}

      <ErrorNote error={removeMut.error} prefix="Could not remove the webhook" />
      <ErrorNote error={error} prefix="Could not load the webhooks" />

      {data && webhooks.length === 0 && (
        <div className="card p-8 text-center">
          <p className="text-muted-foreground text-sm">No webhooks registered</p>
        </div>
      )}

      <div className="space-y-2">
        {webhooks.map((wh) => (
          <div key={wh.id} className="card p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 mb-1">
                  <Webhook className="w-4 h-4 text-primary shrink-0" />
                  <span className="text-sm font-medium truncate">{wh.url}</span>
                  {wh.enabled ? (
                    <ToggleRight className="w-3.5 h-3.5 text-green-500" />
                  ) : (
                    <ToggleLeft className="w-3.5 h-3.5 text-muted-foreground" />
                  )}
                </div>
                <div className="flex flex-wrap gap-1 mt-1">
                  {wh.hookPoints.map((point) => (
                    <span
                      key={point}
                      className="text-xs px-1.5 py-0.5 rounded-sm bg-primary/10 text-primary"
                    >
                      {point}
                    </span>
                  ))}
                </div>
              </div>
              <button
                onClick={() => {
                  removeMut.mutate(wh.id);
                }}
                className="btn-ghost p-1 rounded-sm text-destructive hover:bg-destructive/10"
                title="Remove webhook"
                aria-label="Remove webhook"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Debugger Tab ──────────────────────────────────────────────────

const HOOK_POINT_GROUPS: { group: string; points: string[] }[] = [
  { group: 'System', points: ['system:startup', 'system:shutdown', 'system:error'] },
  {
    group: 'Task',
    points: [
      'task:before-create',
      'task:after-create',
      'task:before-execute',
      'task:after-execute',
      'task:on-error',
    ],
  },
  {
    group: 'Memory',
    points: [
      'memory:before-store',
      'memory:after-store',
      'memory:before-recall',
      'memory:after-recall',
    ],
  },
  {
    group: 'Message',
    points: [
      'message:before-send',
      'message:after-send',
      'message:before-receive',
      'message:after-receive',
    ],
  },
  {
    group: 'AI',
    points: ['ai:before-request', 'ai:after-response', 'ai:on-error'],
  },
  {
    group: 'Security',
    points: ['security:auth-success', 'security:auth-failure', 'security:rate-limited'],
  },
  {
    group: 'Agent',
    points: ['agent:before-delegate', 'agent:after-delegate'],
  },
  {
    group: 'Proactive',
    points: [
      'proactive:trigger-fired',
      'proactive:action-executed',
      'proactive:suggestion-approved',
      'proactive:suggestion-dismissed',
    ],
  },
  {
    group: 'Multimodal',
    points: [
      'multimodal:image-analyzed',
      'multimodal:audio-transcribed',
      'multimodal:speech-generated',
      'multimodal:image-generated',
    ],
  },
];

function DebuggerTab() {
  const [filterPoint, setFilterPoint] = useState('');

  const {
    data: logData,
    isLoading: logLoading,
    error: logError,
    refetch: refetchLog,
    isFetching,
  } = useQuery({
    queryKey: ['hookExecutionLog', filterPoint],
    queryFn: () => fetchHookExecutionLog(filterPoint || undefined),
    refetchInterval: 5000,
  });

  const entries = logData?.entries ?? [];

  return (
    <div className="space-y-4">
      {/* Execution Log */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-muted-foreground" />
            <span className="text-sm font-medium">Execution Log</span>
            <span className="text-xs text-muted-foreground">(last 100, refreshes every 5s)</span>
          </div>
          <div className="flex items-center gap-2">
            <select
              value={filterPoint}
              onChange={(e) => {
                setFilterPoint(e.target.value);
              }}
              className="bg-card border border-border rounded-lg px-2 py-1 text-xs"
            >
              <option value="">All hook points</option>
              {HOOK_POINT_GROUPS.map((group) => (
                <optgroup key={group.group} label={group.group}>
                  {group.points.map((point) => (
                    <option key={point} value={point}>
                      {point}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <button
              onClick={() => {
                void refetchLog();
              }}
              disabled={isFetching}
              className="btn-ghost p-1.5 rounded-sm"
              title="Refresh log"
              aria-label="Refresh log"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isFetching ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {logLoading ? (
          <div className="flex justify-center py-8">
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          </div>
        ) : logError ? (
          <ErrorNote error={logError} prefix="Could not load the log" />
        ) : entries.length === 0 ? (
          <div className="card p-8 text-center">
            <Bug className="w-8 h-8 mx-auto text-muted-foreground mb-3 opacity-40" />
            <p className="text-muted-foreground text-sm">No executions recorded yet</p>
          </div>
        ) : (
          <div className="space-y-1.5">
            {entries.map((entry) => (
              <div
                key={entry.id}
                className={`card px-4 py-2.5 border-l-2 ${
                  entry.errors.length > 0
                    ? 'border-l-destructive'
                    : entry.vetoed
                      ? 'border-l-yellow-500'
                      : 'border-l-green-500'
                }`}
              >
                <div className="flex items-center gap-3 flex-wrap">
                  {/* Status icon */}
                  {entry.errors.length > 0 ? (
                    <AlertCircle className="w-3.5 h-3.5 text-destructive shrink-0" />
                  ) : entry.vetoed ? (
                    <AlertCircle className="w-3.5 h-3.5 text-yellow-500 shrink-0" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5 text-green-500 shrink-0" />
                  )}

                  {/* Hook point */}
                  <span className="text-sm font-medium font-mono">{entry.hookPoint}</span>

                  {/* Test badge */}
                  {entry.isTest && (
                    <span className="flex items-center gap-1 text-xs px-1.5 py-0.5 rounded-sm bg-purple-500/10 text-purple-500 border border-purple-500/20">
                      <FlaskConical className="w-3 h-3" />
                      test
                    </span>
                  )}

                  {/* Vetoed badge */}
                  {entry.vetoed && (
                    <span className="text-xs px-1.5 py-0.5 rounded-sm bg-yellow-500/10 text-yellow-600 border border-yellow-500/20">
                      vetoed
                    </span>
                  )}

                  {/* Handler count */}
                  <span className="text-xs text-muted-foreground">
                    {entry.handlerCount} handler{entry.handlerCount !== 1 ? 's' : ''}
                  </span>

                  {/* Duration */}
                  <span className="text-xs text-muted-foreground">{entry.durationMs}ms</span>

                  {/* Errors */}
                  {entry.errors.length > 0 && (
                    <span
                      className="text-xs text-destructive truncate max-w-[240px]"
                      title={entry.errors.join('; ')}
                    >
                      {entry.errors[0]}
                      {entry.errors.length > 1 && ` (+${entry.errors.length - 1} more)`}
                    </span>
                  )}

                  {/* Timestamp */}
                  <span className="text-xs text-muted-foreground ml-auto">
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
