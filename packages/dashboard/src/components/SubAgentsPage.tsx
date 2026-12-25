import { useState, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Users,
  Play,
  Square,
  Clock,
  CheckCircle,
  XCircle,
  AlertTriangle,
  Loader2,
  Lock,
  Trash2,
  Plus,
  ChevronRight,
  ChevronDown,
  GitBranch,
  X,
  Layers,
  List,
  Share2,
  BookOpen,
} from 'lucide-react';
import { WebGLGraph } from './WebGLGraph';
import type { WebGLGraphNode, WebGLGraphEdge } from './WebGLGraph';
import { SwarmsPage } from './SwarmsPage';
import { FailureNote, lastError } from './personality/shared';
import { ErrorNote } from './common/ErrorNote';
import {
  fetchAgentProfiles,
  fetchDelegations,
  fetchActiveDelegations,
  fetchDelegation,
  cancelDelegation,
  delegateTask,
  createAgentProfile,
  deleteAgentProfile,
  fetchDelegationMessages,
  fetchSecurityPolicy,
  fetchProfileSkills,
  addProfileSkill,
  removeProfileSkill,
  fetchMarketplaceSkills,
  type AgentProfileInfo,
  type DelegationInfo,
  type DelegationMessage,
  type ActiveDelegationInfo,
} from '../api/client';
import type { CatalogSkill } from '../types';

type TabId = 'active' | 'history' | 'profiles' | 'swarms';

const STATUS_ICONS: Record<string, React.ReactNode> = {
  running: <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-500" />,
  pending: <Clock className="w-3.5 h-3.5 text-yellow-500" />,
  completed: <CheckCircle className="w-3.5 h-3.5 text-green-500" />,
  failed: <XCircle className="w-3.5 h-3.5 text-red-500" />,
  cancelled: <Square className="w-3.5 h-3.5 text-muted-foreground" />,
  timeout: <AlertTriangle className="w-3.5 h-3.5 text-orange-500" />,
};

const STATUS_COLORS: Record<string, string> = {
  running: 'bg-blue-500/10 text-blue-500 border-blue-500/20',
  pending: 'bg-yellow-500/10 text-yellow-500 border-yellow-500/20',
  completed: 'bg-green-500/10 text-green-500 border-green-500/20',
  failed: 'bg-red-500/10 text-red-500 border-red-500/20',
  cancelled: 'bg-muted text-muted-foreground border-border',
  timeout: 'bg-orange-500/10 text-orange-500 border-orange-500/20',
};

export function SubAgentsPage({ embedded }: { embedded?: boolean } = {}) {
  const [activeTab, setActiveTab] = useState<TabId>('active');
  const [showNewProfile, setShowNewProfile] = useState(false);
  const [showDelegate, setShowDelegate] = useState(false);
  const [delegateProfile, setDelegateProfile] = useState('researcher');
  const [delegateTaskText, setDelegateTaskText] = useState('');
  const [delegateContext, setDelegateContext] = useState('');
  const queryClient = useQueryClient();

  const {
    data: securityPolicy,
    isLoading: policyLoading,
    error: policyError,
  } = useQuery({
    queryKey: ['security-policy'],
    queryFn: fetchSecurityPolicy,
    staleTime: 30000,
  });

  const { data: profilesData, error: profilesError } = useQuery({
    queryKey: ['agentProfiles'],
    queryFn: fetchAgentProfiles,
  });

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const profiles = profilesData?.profiles ?? [];

  const delegateMut = useMutation({
    mutationFn: delegateTask,
    onSuccess: ({ status }) => {
      // What failed keeps the form, with the reason, for another try.
      if (status === 'completed') {
        setDelegateProfile(profiles[0]?.name ?? 'researcher');
        setDelegateTaskText('');
        setDelegateContext('');
        setShowDelegate(false);
        // It has ended, so its result is there and not among the active ones
        setActiveTab('history');
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['activeDelegations'] });
      void queryClient.invalidateQueries({ queryKey: ['delegations'] });
    },
  });

  const outcome = delegateMut.data;
  const delegateError =
    delegateMut.error ??
    (outcome && outcome.status !== 'completed'
      ? new Error(`Delegation ${outcome.status}${outcome.error ? `: ${outcome.error}` : ''}`)
      : null);

  // Security policy is the single gate — if allowSubAgents is on, delegation is available.
  // Per-personality delegation is controlled separately via creationConfig.subAgents.
  const enabled = securityPolicy?.allowSubAgents === true;

  const swarmsAllowed = securityPolicy?.allowSwarms ?? false;

  // If swarms gets disabled while on the swarms tab, fall back to active
  useEffect(() => {
    if (activeTab === 'swarms' && !swarmsAllowed) {
      setActiveTab('active');
    }
  }, [activeTab, swarmsAllowed]);

  // Sync selected profile to first available when profiles load (e.g. if 'researcher' was deleted)
  useEffect(() => {
    if (profiles.length > 0 && !profiles.find((p) => p.name === delegateProfile)) {
      setDelegateProfile(profiles[0].name);
    }
  }, [profiles, delegateProfile]);

  if (!securityPolicy) {
    return (
      <div className="space-y-4">
        {!embedded && <h1 className="text-xl sm:text-2xl font-bold tracking-tight">Sub-Agents</h1>}
        {policyLoading && (
          <Loader2 className="w-6 h-6 mx-auto animate-spin text-muted-foreground" />
        )}
        <ErrorNote error={policyError} prefix="Could not load the security policy" />
      </div>
    );
  }

  if (!enabled) {
    return (
      <div className="space-y-4">
        {!embedded && <h1 className="text-xl sm:text-2xl font-bold tracking-tight">Sub-Agents</h1>}
        <div className="card p-8 text-center space-y-4">
          <Users className="w-12 h-12 mx-auto text-muted-foreground" />
          <div>
            <h2 className="text-lg font-semibold mb-2">Delegation Not Enabled</h2>
            <p className="text-muted-foreground text-sm">
              Enable sub-agent delegation in{' '}
              <a href="/settings?tab=security" className="text-primary hover:underline">
                Settings → Security
              </a>{' '}
              to allow personalities to spawn and delegate tasks to sub-agents.
            </p>
          </div>
        </div>
      </div>
    );
  }

  const tabs: { id: TabId; label: string; icon?: React.ReactNode }[] = [
    { id: 'profiles', label: 'Profiles' },
    { id: 'active', label: 'Active' },
    ...(swarmsAllowed
      ? [{ id: 'swarms' as TabId, label: 'Swarms', icon: <Layers className="w-3.5 h-3.5" /> }]
      : []),
    { id: 'history', label: 'History' },
  ];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          {!embedded && (
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight">Sub-Agents</h1>
          )}
          <p className="text-xs text-muted-foreground">
            Swarm infers task complexity and scales automatically — from a single focused sub-agent
            to multiple agents working in parallel.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => {
              // While one runs, the form must not take the same task again
              if (!delegateMut.isPending) delegateMut.reset();
              setShowDelegate(!showDelegate);
            }}
            className="btn btn-ghost flex items-center gap-1.5 text-sm px-3 py-1.5"
          >
            <Play className="w-3.5 h-3.5" />
            Delegate Task
          </button>
        </div>
      </div>

      {showDelegate && (
        <div className="card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="font-medium text-sm">Delegate Task</span>
            <button
              onClick={() => {
                setShowDelegate(false);
                setDelegateTaskText('');
                setDelegateContext('');
              }}
              className="btn-ghost p-1 rounded-sm"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Profile</label>
            <select
              value={delegateProfile}
              onChange={(e) => {
                setDelegateProfile(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm"
            >
              {profiles.map((p: AgentProfileInfo) => (
                <option key={p.id} value={p.name}>
                  {p.name}
                  {p.isBuiltin ? ' (built-in)' : ''}
                </option>
              ))}
            </select>
            {(() => {
              const sel = profiles.find((p) => p.name === delegateProfile);
              return sel?.description ? (
                <p className="text-xs text-muted-foreground mt-1">{sel.description}</p>
              ) : null;
            })()}
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Task</label>
            <textarea
              aria-label="Task"
              value={delegateTaskText}
              onChange={(e) => {
                setDelegateTaskText(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm min-h-[80px] resize-y"
              placeholder="Describe the task for the sub-agent..."
            />
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Context (optional)</label>
            <textarea
              value={delegateContext}
              onChange={(e) => {
                setDelegateContext(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm min-h-[60px] resize-y"
              placeholder="Additional context..."
            />
          </div>
          <FailureNote errors={[profilesError, delegateError]} />
          <button
            className="btn btn-ghost"
            disabled={!delegateTaskText.trim() || delegateMut.isPending}
            onClick={() => {
              delegateMut.mutate({
                profile: delegateProfile,
                task: delegateTaskText,
                context: delegateContext || undefined,
              });
            }}
          >
            {delegateMut.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Delegate'}
          </button>
        </div>
      )}

      {/* Tabs */}
      <div className="flex gap-1 border-b border-border overflow-x-auto scrollbar-hide">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            onClick={() => {
              setActiveTab(tab.id);
            }}
            className={`flex items-center gap-1.5 px-4 py-2 text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
              activeTab === tab.id
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {tab.icon}
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'active' && (
        <ActiveDelegationsTab
          profiles={profiles}
          onDelegate={(profileName) => {
            setDelegateProfile(profileName);
            setShowDelegate(true);
          }}
        />
      )}
      {activeTab === 'history' && <HistoryTab />}
      {activeTab === 'profiles' && (
        <ProfilesTab
          showNewProfile={showNewProfile}
          onToggleNewProfile={() => {
            setShowNewProfile(!showNewProfile);
          }}
          onCloseNewProfile={() => {
            setShowNewProfile(false);
          }}
        />
      )}
      {activeTab === 'swarms' && <SwarmsPage allowSubAgents={enabled} />}
    </div>
  );
}

// ── Active Delegations Tab ────────────────────────────────────────

function ActiveDelegationsTab({
  profiles,
  onDelegate,
}: {
  profiles: AgentProfileInfo[];
  onDelegate: (profileName: string) => void;
}) {
  const queryClient = useQueryClient();
  const { data, isLoading, error } = useQuery({
    queryKey: ['activeDelegations'],
    queryFn: fetchActiveDelegations,
    // Others start delegations too, so it keeps looking for the first one.
    refetchInterval: (query) => (query.state.data?.delegations.length ? 2000 : 10_000),
  });

  const cancelMut = useMutation({
    mutationFn: cancelDelegation,
    // Also after a refusal: the delegation has ended then
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['activeDelegations'] });
      void queryClient.invalidateQueries({ queryKey: ['delegations'] });
    },
  });

  const delegations = data?.delegations ?? [];

  if (isLoading) {
    return (
      <div className="flex justify-center py-8">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (error) return <FailureNote errors={[error]} />;

  if (delegations.length === 0) {
    return (
      <div className="card p-6 text-center space-y-4">
        <Users className="w-10 h-10 mx-auto text-muted-foreground" />
        <div>
          <p className="text-sm font-medium mb-1">No active delegations</p>
          <p className="text-xs text-muted-foreground">
            Spin up a sub-agent by delegating a task to one of the{' '}
            {profiles.length > 0 ? `${profiles.length} available` : ''} profiles below.
          </p>
        </div>
        {profiles.length > 0 && (
          <div className="flex flex-wrap justify-center gap-2">
            {profiles.slice(0, 4).map((p) => (
              <button
                key={p.id}
                onClick={() => {
                  onDelegate(p.name);
                }}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs border rounded-lg hover:bg-muted/50 transition-colors"
                title={p.description}
              >
                <Play className="w-3 h-3" />
                {p.name}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <FailureNote errors={[cancelMut.error]} />
      {delegations.map((d: ActiveDelegationInfo) => (
        <div key={d.delegationId} className="card p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 mb-1">
                {STATUS_ICONS[d.status]}
                <span className="text-sm font-medium">{d.profileName}</span>
                <span
                  className={`text-xs px-1.5 py-0.5 rounded-sm border ${STATUS_COLORS[d.status] ?? ''}`}
                >
                  {d.status}
                </span>
                {d.depth > 0 && (
                  <span className="text-xs text-muted-foreground">depth: {d.depth}</span>
                )}
              </div>
              <p className="text-sm text-muted-foreground truncate">{d.task}</p>
              <div className="flex items-center gap-4 mt-2 text-xs text-muted-foreground">
                <span>{formatDuration(d.elapsedMs)}</span>
                <span>
                  {d.tokensUsed.toLocaleString()} / {d.tokenBudget.toLocaleString()} tokens
                </span>
                <TokenBar used={d.tokensUsed} budget={d.tokenBudget} />
              </div>
            </div>
            <button
              onClick={() => {
                cancelMut.mutate(d.delegationId);
              }}
              className="btn-ghost p-1.5 rounded-sm text-destructive hover:bg-destructive/10"
              title="Cancel delegation"
            >
              <Square className="w-4 h-4" />
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

// ── History Tab ───────────────────────────────────────────────────

function HistoryTab() {
  const [statusFilter, setStatusFilter] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const { data, isLoading, error } = useQuery({
    queryKey: ['delegations', statusFilter],
    queryFn: () => fetchDelegations({ status: statusFilter || undefined, limit: 50 }),
    refetchInterval: (query) =>
      query.state.data?.delegations.some((d) => d.status === 'pending' || d.status === 'running')
        ? 5000
        : false,
  });

  const delegations = data?.delegations ?? [];

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <select
          value={statusFilter}
          onChange={(e) => {
            setStatusFilter(e.target.value);
          }}
          className="bg-card border border-border rounded-lg text-sm py-1.5 px-2 w-40"
        >
          <option value="">All statuses</option>
          <option value="completed">Completed</option>
          <option value="failed">Failed</option>
          <option value="cancelled">Cancelled</option>
          <option value="timeout">Timeout</option>
        </select>
      </div>

      {isLoading && (
        <div className="flex justify-center py-8">
          <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
        </div>
      )}

      <FailureNote errors={[error]} />

      {!isLoading && !error && delegations.length === 0 && (
        <div className="card p-8 text-center">
          <p className="text-muted-foreground text-sm">No delegations found</p>
        </div>
      )}

      {delegations.map((d: DelegationInfo) => (
        <div key={d.id} className="card">
          <button
            onClick={() => {
              setExpandedId(expandedId === d.id ? null : d.id);
            }}
            className="w-full text-left p-4"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                {STATUS_ICONS[d.status]}
                <span className="text-sm font-medium truncate">{d.task}</span>
                <span
                  className={`text-xs px-1.5 py-0.5 rounded-sm border ${STATUS_COLORS[d.status] ?? ''}`}
                >
                  {d.status}
                </span>
              </div>
              <div className="flex items-center gap-3 text-xs text-muted-foreground">
                <span>{(d.tokensUsedPrompt + d.tokensUsedCompletion).toLocaleString()} tokens</span>
                {d.completedAt && d.startedAt && (
                  <span>{formatDuration(d.completedAt - d.startedAt)}</span>
                )}
                <span>{new Date(d.createdAt).toLocaleString()}</span>
                {expandedId === d.id ? (
                  <ChevronDown className="w-4 h-4" />
                ) : (
                  <ChevronRight className="w-4 h-4" />
                )}
              </div>
            </div>
          </button>

          {expandedId === d.id && <DelegationDetail delegation={d} />}
        </div>
      ))}
    </div>
  );
}

function messageText({ content, toolCalls, toolResult }: DelegationMessage): string {
  const text = content || JSON.stringify(toolCalls ?? toolResult) || '';
  return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}

const DELEGATION_STATUS_COLOR: Record<string, string> = {
  running: '#f59e0b',
  completed: '#10b981',
  failed: '#ef4444',
  timeout: '#ef4444',
  cancelled: '#6b7280',
  pending: '#818cf8',
};

function DelegationDetail({ delegation }: { delegation: DelegationInfo }) {
  const [showTree, setShowTree] = useState(false);
  const [historyView, setHistoryView] = useState<'list' | 'graph'>('list');
  const { data: messagesData, error: messagesError } = useQuery({
    // With the status: a delegation that has ended has more to show than while it ran
    queryKey: ['delegationMessages', delegation.id, delegation.status],
    queryFn: () => fetchDelegationMessages(delegation.id),
  });

  const {
    data: treeData,
    isLoading: treeLoading,
    error: treeError,
  } = useQuery({
    queryKey: ['delegationTree', delegation.id, delegation.status],
    queryFn: () => fetchDelegation(delegation.id),
    enabled: showTree,
  });

  const messages = messagesData?.messages ?? [];
  const tree = treeData?.tree ?? [];

  const graphNodes: WebGLGraphNode[] = tree.map((d) => ({
    id: d.id,
    label: d.task.slice(0, 30) + (d.task.length > 30 ? '…' : ''),
    color: DELEGATION_STATUS_COLOR[d.status] ?? '#888',
    size: d.depth === 0 ? 10 : 6,
  }));

  const graphEdges: WebGLGraphEdge[] = tree
    .filter((d) => d.parentDelegationId)
    .map((d) => ({ source: d.parentDelegationId!, target: d.id, color: '#555' }));

  return (
    <div className="border-t px-4 py-3 space-y-3">
      {delegation.result && (
        <div>
          <p className="text-xs font-medium text-muted-foreground mb-1">Result</p>
          <pre className="text-xs bg-muted p-2 rounded-sm whitespace-pre-wrap max-h-48 overflow-y-auto">
            {delegation.result}
          </pre>
        </div>
      )}
      {delegation.error && (
        <div>
          <p className="text-xs font-medium text-destructive mb-1">Error</p>
          <pre className="text-xs bg-destructive/10 p-2 rounded-sm">{delegation.error}</pre>
        </div>
      )}

      {/* Execution Tree Toggle */}
      <div className="flex items-center justify-between gap-2">
        <button
          onClick={() => {
            setShowTree(!showTree);
          }}
          className="flex items-center gap-1.5 text-xs text-primary hover:text-primary/80 transition-colors"
        >
          <GitBranch className="w-3.5 h-3.5" />
          {showTree ? 'Hide Execution Tree' : 'Show Execution Tree'}
        </button>
        {showTree && tree.length > 0 && (
          <div className="flex items-center gap-0.5">
            <button
              onClick={() => {
                setHistoryView('list');
              }}
              className={`p-1 rounded-sm transition-colors ${historyView === 'list' ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground'}`}
              title="List view"
            >
              <List className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => {
                setHistoryView('graph');
              }}
              className={`p-1 rounded-sm transition-colors ${historyView === 'graph' ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground'}`}
              title="Graph view"
            >
              <Share2 className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>

      {showTree && (
        <div className="p-3 rounded-lg bg-muted/20 border border-border/50">
          <p className="text-xs font-medium text-muted-foreground mb-2">Execution Tree</p>
          {treeError ? (
            <FailureNote errors={[treeError]} />
          ) : treeLoading ? (
            <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
          ) : tree.length === 0 ? (
            <p className="text-xs text-muted-foreground">No sub-delegations found.</p>
          ) : historyView === 'graph' ? (
            <WebGLGraph
              nodes={graphNodes}
              edges={graphEdges}
              height={480}
              layout="dagre"
              onNodeClick={(_id) => {
                // Future: scroll-to or modal on graph node click
              }}
            />
          ) : (
            <ExecutionTree nodes={tree} rootId={delegation.id} />
          )}
        </div>
      )}

      <FailureNote errors={[messagesError]} />
      {messages.length > 0 && (
        <div>
          <p className="text-xs font-medium text-muted-foreground mb-1">
            Conversation ({messages.length} messages)
          </p>
          <div className="space-y-1 max-h-64 overflow-y-auto">
            {messages.map((msg) => (
              <div
                key={msg.id}
                className={`text-xs p-2 rounded ${
                  msg.role === 'assistant'
                    ? 'bg-primary/5 border-l-2 border-primary'
                    : msg.role === 'system'
                      ? 'bg-muted text-muted-foreground'
                      : msg.role === 'tool'
                        ? 'bg-yellow-500/5 border-l-2 border-yellow-500'
                        : 'bg-muted/50'
                }`}
              >
                <span className="font-medium capitalize">{msg.role}: </span>
                <span className="whitespace-pre-wrap">{messageText(msg)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Execution Tree ───────────────────────────────────────────────

interface TreeNode extends DelegationInfo {
  children: TreeNode[];
}

function buildTree(nodes: DelegationInfo[], rootId: string): TreeNode[] {
  const nodeMap = new Map<string, TreeNode>();
  for (const node of nodes) {
    nodeMap.set(node.id, { ...node, children: [] });
  }
  const roots: TreeNode[] = [];
  for (const node of nodeMap.values()) {
    if (node.parentDelegationId && nodeMap.has(node.parentDelegationId)) {
      nodeMap.get(node.parentDelegationId)!.children.push(node);
    } else if (node.id !== rootId) {
      roots.push(node);
    }
  }
  // If root itself is in the tree, use it
  if (nodeMap.has(rootId)) {
    return [nodeMap.get(rootId)!];
  }
  return roots;
}

function ExecutionTree({ nodes, rootId }: { nodes: DelegationInfo[]; rootId: string }) {
  const tree = buildTree(nodes, rootId);
  if (tree.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">Single delegation (no sub-agents spawned).</p>
    );
  }
  return (
    <div className="space-y-0.5">
      {tree.map((node) => (
        <TreeNodeRow key={node.id} node={node} depth={0} />
      ))}
    </div>
  );
}

function TreeNodeRow({ node, depth }: { node: TreeNode; depth: number }) {
  const totalTokens = node.tokensUsedPrompt + node.tokensUsedCompletion;
  const _pct = node.tokenBudget > 0 ? Math.min((totalTokens / node.tokenBudget) * 100, 100) : 0;

  return (
    <>
      <div
        className="flex items-center gap-2 py-1.5 px-2 rounded-sm hover:bg-muted/30 transition-colors"
        style={{ paddingLeft: `${depth * 20 + 8}px` }}
      >
        {depth > 0 && <span className="text-muted-foreground/40 text-xs">{'└'}</span>}
        <span className="shrink-0">{STATUS_ICONS[node.status]}</span>
        <span className="text-xs font-medium truncate flex-1" title={node.task}>
          {node.task.length > 60 ? node.task.slice(0, 60) + '...' : node.task}
        </span>
        <span
          className={`text-xs px-1.5 py-0.5 rounded-sm border ${STATUS_COLORS[node.status] ?? ''}`}
        >
          {node.status}
        </span>
        <span className="text-xs text-muted-foreground whitespace-nowrap">d:{node.depth}</span>
        <span className="text-xs text-muted-foreground font-mono whitespace-nowrap">
          {totalTokens.toLocaleString()}/{node.tokenBudget.toLocaleString()}
        </span>
        <div className="w-12">
          <TokenBar used={totalTokens} budget={node.tokenBudget} />
        </div>
        {node.completedAt && node.startedAt && (
          <span className="text-xs text-muted-foreground whitespace-nowrap">
            {formatDuration(node.completedAt - node.startedAt)}
          </span>
        )}
      </div>
      {node.children.map((child) => (
        <TreeNodeRow key={child.id} node={child} depth={depth + 1} />
      ))}
    </>
  );
}

// ── Profiles Tab ──────────────────────────────────────────────────

function ProfilesTab({
  showNewProfile,
  onToggleNewProfile,
  onCloseNewProfile,
}: {
  showNewProfile: boolean;
  onToggleNewProfile: () => void;
  onCloseNewProfile: () => void;
}) {
  const queryClient = useQueryClient();
  const [profileName, setProfileName] = useState('');
  const [profileDesc, setProfileDesc] = useState('');
  const [profilePrompt, setProfilePrompt] = useState('');
  const [profileBudget, setProfileBudget] = useState(50000);
  const [profileTools, setProfileTools] = useState('');

  const { data, isLoading, error } = useQuery({
    queryKey: ['agentProfiles'],
    queryFn: fetchAgentProfiles,
  });

  const deleteMut = useMutation({
    mutationFn: deleteAgentProfile,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['agentProfiles'] });
    },
  });

  const createMut = useMutation({
    mutationFn: createAgentProfile,
    onSuccess: () => {
      setProfileName('');
      setProfileDesc('');
      setProfilePrompt('');
      setProfileBudget(50000);
      setProfileTools('');
      onCloseNewProfile();
      void queryClient.invalidateQueries({ queryKey: ['agentProfiles'] });
    },
  });

  const profiles = data?.profiles ?? [];

  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <button
          onClick={onToggleNewProfile}
          className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium border rounded-lg hover:bg-muted/50 transition-colors"
        >
          <Plus className="w-3.5 h-3.5" />
          New Profile
        </button>
      </div>

      {showNewProfile && (
        <div className="card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="font-medium text-sm">New Agent Profile</span>
            <button
              onClick={() => {
                onCloseNewProfile();
                setProfileName('');
                setProfileDesc('');
                setProfilePrompt('');
                setProfileBudget(50000);
                setProfileTools('');
              }}
              className="btn-ghost p-1 rounded-sm"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Name</label>
            <input
              value={profileName}
              onChange={(e) => {
                setProfileName(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm"
              placeholder="e.g. reviewer"
            />
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Description</label>
            <input
              value={profileDesc}
              onChange={(e) => {
                setProfileDesc(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm"
              placeholder="What this agent specializes in"
            />
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">System Prompt</label>
            <textarea
              value={profilePrompt}
              onChange={(e) => {
                setProfilePrompt(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm min-h-[120px] resize-y"
              placeholder="You are a..."
            />
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Max Token Budget</label>
            <input
              type="number"
              value={profileBudget}
              onChange={(e) => {
                setProfileBudget(Number(e.target.value));
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm"
              min={20000}
              max={500000}
            />
          </div>
          <div>
            <label className="text-sm font-medium block mb-1">Allowed Tools</label>
            <textarea
              value={profileTools}
              onChange={(e) => {
                setProfileTools(e.target.value);
              }}
              className="w-full bg-card border border-border rounded-lg px-3 py-2 text-sm min-h-[60px] resize-y font-mono text-xs"
              placeholder={
                'Leave blank for all tools\nOr enter patterns, one per line:\n  web_*\n  fs_*\n  memory_recall'
              }
            />
            <p className="text-[10px] text-muted-foreground mt-0.5">
              Blank = all tools. Supports prefix wildcards (web_*) and exact names.
            </p>
          </div>
          <FailureNote errors={[createMut.error]} />
          <button
            className="btn btn-ghost"
            disabled={!profileName.trim() || !profilePrompt.trim() || createMut.isPending}
            onClick={() => {
              const allowedTools = profileTools
                .split(/[\n,]/)
                .map((s) => s.trim())
                .filter(Boolean);
              createMut.mutate({
                name: profileName,
                description: profileDesc,
                systemPrompt: profilePrompt,
                maxTokenBudget: profileBudget,
                allowedTools,
              });
            }}
          >
            {createMut.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Create'}
          </button>
        </div>
      )}

      {isLoading && (
        <div className="flex justify-center py-8">
          <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
        </div>
      )}

      <FailureNote errors={[error, deleteMut.error]} />

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {profiles.map((p: AgentProfileInfo) => (
          <div key={p.id} className="card p-4">
            <div className="flex items-start justify-between gap-2 mb-2">
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold">{p.name}</span>
                {p.isBuiltin && (
                  <Lock
                    className="w-3.5 h-3.5 text-muted-foreground"
                    aria-label="Built-in profile"
                  />
                )}
              </div>
              {!p.isBuiltin && (
                <button
                  onClick={() => {
                    deleteMut.mutate(p.id);
                  }}
                  className="btn-ghost p-1 rounded-sm text-destructive hover:bg-destructive/10"
                  title="Delete profile"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <p className="text-xs text-muted-foreground mb-2">{p.description}</p>
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <span>{p.maxTokenBudget.toLocaleString()} tokens</span>
              {p.defaultModel && <span>Model: {p.defaultModel}</span>}
              {p.allowedTools.length > 0 ? (
                <span title={p.allowedTools.join(', ')}>
                  {p.allowedTools.length} tool pattern{p.allowedTools.length !== 1 ? 's' : ''}
                </span>
              ) : (
                <span className="opacity-50">All tools</span>
              )}
            </div>
            <ProfileSkillsSection profileId={p.id} />
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Profile Skills Section ────────────────────────────────────────────────────

function ProfileSkillsSection({ profileId }: { profileId: string }) {
  const [expanded, setExpanded] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const queryClient = useQueryClient();

  const {
    data: skillsData,
    isLoading,
    error: loadError,
  } = useQuery({
    queryKey: ['profileSkills', profileId],
    queryFn: () => fetchProfileSkills(profileId),
    enabled: expanded,
  });

  const { data: mpData, error: catalogError } = useQuery({
    queryKey: ['marketplace', '', 'all', 0],
    queryFn: () => fetchMarketplaceSkills(undefined, undefined, undefined, undefined, 50, 0),
    enabled: expanded && showAdd,
  });

  const addMut = useMutation({
    mutationFn: (skillId: string) => addProfileSkill(profileId, skillId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['profileSkills', profileId] });
      setShowAdd(false);
    },
  });

  const removeMut = useMutation({
    mutationFn: (skillId: string) => removeProfileSkill(profileId, skillId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['profileSkills', profileId] });
    },
  });

  const installedSkills = skillsData?.skills ?? [];
  const availableSkills = (mpData?.skills ?? []).filter(
    (s: CatalogSkill) => !installedSkills.some((i) => i.id === s.id)
  );

  return (
    <div className="mt-2 border-t border-border pt-2">
      <button
        className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors w-full"
        onClick={() => {
          setExpanded((e) => !e);
        }}
      >
        <BookOpen className="w-3 h-3" />
        Skills{skillsData ? ` (${installedSkills.length})` : ''}
        {expanded ? (
          <ChevronDown className="w-3 h-3 ml-auto" />
        ) : (
          <ChevronRight className="w-3 h-3 ml-auto" />
        )}
      </button>

      {expanded && (
        <div className="mt-2 space-y-1">
          <FailureNote errors={[loadError, catalogError, lastError(addMut, removeMut)]} />
          {isLoading ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-muted-foreground" />
          ) : loadError ? null : installedSkills.length === 0 ? (
            <p className="text-xs text-muted-foreground">No skills installed</p>
          ) : (
            installedSkills.map((skill: CatalogSkill) => (
              <div key={skill.id} className="flex items-center justify-between gap-2">
                <span className="text-xs">{skill.name}</span>
                <button
                  className="p-0.5 text-muted-foreground hover:text-destructive"
                  onClick={() => {
                    removeMut.mutate(skill.id);
                  }}
                  disabled={removeMut.isPending}
                  title="Remove skill"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ))
          )}

          {showAdd ? (
            <div className="space-y-1">
              {!mpData ? (
                !catalogError && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-muted-foreground" />
                )
              ) : availableSkills.length === 0 ? (
                <p className="text-xs text-muted-foreground">No more skills available</p>
              ) : (
                availableSkills.slice(0, 10).map((s: CatalogSkill) => (
                  <button
                    key={s.id}
                    className="block text-xs text-left w-full hover:bg-muted px-1.5 py-0.5 rounded-sm"
                    onClick={() => {
                      addMut.mutate(s.id);
                    }}
                    disabled={addMut.isPending}
                  >
                    {s.name}
                  </button>
                ))
              )}
              <button
                className="text-xs text-muted-foreground hover:text-foreground"
                onClick={() => {
                  setShowAdd(false);
                }}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground mt-1"
              onClick={() => {
                setShowAdd(true);
              }}
            >
              <Plus className="w-3 h-3" /> Add skill
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ── Helpers ───────────────────────────────────────────────────────

function TokenBar({ used, budget }: { used: number; budget: number }) {
  const pct = Math.min((used / budget) * 100, 100);
  return (
    <div className="w-20 h-1.5 bg-muted rounded-full overflow-hidden">
      <div
        className={`h-full rounded-full transition-all ${
          pct > 80 ? 'bg-destructive' : pct > 50 ? 'bg-yellow-500' : 'bg-primary'
        }`}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}m ${remainingSeconds}s`;
}
