/**
 * WorkflowBuilder — Visual DAG editor using ReactFlow.
 *
 * Layout: left step-type palette | center ReactFlow canvas | right config panel.
 */

import { useState, useCallback, useEffect, lazy, Suspense } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  addEdge,
  Background,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  useNodesState,
  useEdgesState,
  type Node,
  type NodeProps,
  type Edge,
  type Connection,
  type NodeTypes,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  Save,
  Play,
  ChevronLeft,
  Loader2,
  Bot,
  Wrench,
  GitBranch,
  Shuffle,
  Database,
  Webhook,
  GitMerge,
  Users,
  Cpu,
  X,
  History,
  Repeat,
  LayoutList,
  Code,
  Timer,
  Bell,
  ShieldCheck,
  HardDrive,
  Send,
} from 'lucide-react';
import {
  fetchWorkflow,
  createWorkflow,
  updateWorkflow,
  triggerWorkflow,
  type WorkflowDefinition,
  type WorkflowStep,
  type WorkflowEdge,
} from '../api/client';

const WorkflowVersionHistory = lazy(() => import('../components/workflow/WorkflowVersionHistory'));

// ── Step type metadata ────────────────────────────────────────────────

/**
 * What a new step starts with. The server runs these types; the others below can come with a stored
 * definition, but a run stops at them, so the palette does not offer them.
 */
const RUNNABLE: Record<string, Record<string, unknown>> = {
  agent: { profile: 'assistant', taskTemplate: '' },
  condition: { expression: '' },
  transform: { outputTemplate: '' },
  delay: { durationMs: 1000 },
};

const STEP_TYPES = [
  { type: 'agent', label: 'Agent', icon: Bot, color: 'bg-blue-100 text-blue-800' },
  { type: 'tool', label: 'Tool', icon: Wrench, color: 'bg-purple-100 text-purple-800' },
  { type: 'mcp', label: 'MCP', icon: Cpu, color: 'bg-indigo-100 text-indigo-800' },
  {
    type: 'condition',
    label: 'Condition',
    icon: GitBranch,
    color: 'bg-yellow-100 text-yellow-800',
  },
  { type: 'transform', label: 'Transform', icon: Shuffle, color: 'bg-orange-100 text-orange-800' },
  { type: 'resource', label: 'Resource', icon: Database, color: 'bg-green-100 text-green-800' },
  { type: 'webhook', label: 'Webhook', icon: Webhook, color: 'bg-pink-100 text-pink-800' },
  {
    type: 'subworkflow',
    label: 'Sub-Workflow',
    icon: GitMerge,
    color: 'bg-teal-100 text-teal-800',
  },
  { type: 'swarm', label: 'Swarm', icon: Users, color: 'bg-red-100 text-red-800' },
  { type: 'loop', label: 'Loop', icon: Repeat, color: 'bg-amber-100 text-amber-800' },
  {
    type: 'parallel_map',
    label: 'Parallel Map',
    icon: LayoutList,
    color: 'bg-cyan-100 text-cyan-800',
  },
  { type: 'code_execution', label: 'Code', icon: Code, color: 'bg-emerald-100 text-emerald-800' },
  { type: 'delay', label: 'Delay', icon: Timer, color: 'bg-slate-100 text-slate-800' },
  { type: 'notification', label: 'Notification', icon: Bell, color: 'bg-rose-100 text-rose-800' },
  {
    type: 'data_validation',
    label: 'Validate',
    icon: ShieldCheck,
    color: 'bg-lime-100 text-lime-800',
  },
  { type: 'cache_lookup', label: 'Cache', icon: HardDrive, color: 'bg-violet-100 text-violet-800' },
  {
    type: 'a2a_delegate',
    label: 'A2A Delegate',
    icon: Send,
    color: 'bg-fuchsia-100 text-fuchsia-800',
  },
] as const;

const PALETTE = STEP_TYPES.filter(({ type }) => type in RUNNABLE);

function stepTypeColor(type: string): string {
  return STEP_TYPES.find((s) => s.type === type)?.color ?? 'bg-gray-100 text-gray-800';
}

// ── Custom node ───────────────────────────────────────────────────────

type StepNodeType = Node<{
  label: string;
  type: string;
  selected?: boolean;
  stepData?: Partial<WorkflowStep>;
  /** The config as it was typed; while it is being edited it need not be valid JSON. */
  configText?: string;
}>;

function StepNode({ data }: NodeProps<StepNodeType>) {
  const colorClass = stepTypeColor(data.type);
  return (
    <div
      className={`px-3 py-2 rounded-lg border-2 bg-card shadow-xs min-w-[120px] ${
        data.selected ? 'border-primary' : 'border-border'
      }`}
    >
      {/* React Flow draws an edge only between handles. */}
      <Handle type="target" position={Position.Left} />
      <Handle type="source" position={Position.Right} />
      <div
        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-xs font-medium mb-1 ${colorClass}`}
      >
        {data.type}
      </div>
      <div className="text-sm font-medium truncate max-w-[140px]">{data.label}</div>
    </div>
  );
}

const nodeTypes: NodeTypes = { step: StepNode };

// ── Conversion helpers ────────────────────────────────────────────────

function definitionToFlow(
  steps: WorkflowStep[],
  edges: WorkflowEdge[]
): { nodes: StepNodeType[]; edges: Edge[] } {
  const nodes: StepNodeType[] = steps.map((step, i) => ({
    id: step.id,
    type: 'step',
    position: { x: (i % 4) * 200, y: Math.floor(i / 4) * 120 },
    data: { label: step.name, type: step.type, stepData: step },
  }));

  // The engine follows `dependsOn`. A definition from outside the builder may have that alone, and
  // saving derives it from the edges again, so a dependency without an edge gets one here.
  const hasEdge = new Set(edges.map((e) => `${e.source}\n${e.target}`));
  const dependencies = steps.flatMap((step) =>
    (step.dependsOn ?? [])
      .filter((source) => !hasEdge.has(`${source}\n${step.id}`))
      .map((source): WorkflowEdge => ({ source, target: step.id }))
  );

  const rfEdges: Edge[] = [...edges, ...dependencies].map((e, i) => ({
    id: `e-${i}-${e.source}-${e.target}`,
    source: e.source,
    target: e.target,
    label: e.label,
    animated: true,
  }));

  return { nodes, edges: rfEdges };
}

type Order = Pick<Edge, 'source' | 'target'>;

/** Whether a new edge would close a cycle, which the engine refuses to run. */
function closesCycle(source: string, target: string, edges: Order[]): boolean {
  const reachable = new Set([target]);
  // A Set also visits what is added while it is being iterated.
  for (const step of reachable) {
    for (const e of edges) if (e.source === step) reachable.add(e.target);
  }
  return reachable.has(source);
}

/** The step that runs when this one fails, unless it is gone. */
function fallbackOf(node: StepNodeType, nodes: StepNodeType[]): string | undefined {
  const { onError, fallbackStepId } = node.data.stepData ?? {};
  return onError === 'fallback' && nodes.some((n) => n.id === fallbackStepId)
    ? fallbackStepId
    : undefined;
}

/** What decides which step comes first: the edges, and that a fallback follows its step. */
function stepOrder(nodes: StepNodeType[], edges: Edge[]): Order[] {
  return nodes.reduce<Order[]>((order, node) => {
    const target = fallbackOf(node, nodes);
    return target ? [...order, { source: node.id, target }] : order;
  }, edges);
}

/** The JSON object in `text`, or null when there is none. */
function parseConfig(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function flowToDefinition(
  nodes: StepNodeType[],
  edges: Edge[],
  name: string,
  description?: string
): Partial<WorkflowDefinition> {
  const steps: WorkflowStep[] = nodes.map((n) => {
    const existing = n.data.stepData ?? {};
    const dependsOn = edges.filter((e) => e.target === n.id).map((e) => e.source);
    const typed = n.data.configText;
    const config = typed === undefined ? (existing.config ?? {}) : parseConfig(typed);
    if (config === null) {
      throw new Error(`Step "${n.data.label}": the config is not a JSON object`);
    }
    return {
      // Keeps the fields the builder has no control for, such as triggerMode.
      ...existing,
      id: n.id,
      type: existing.type ?? 'agent',
      name: n.data.label ?? n.id,
      config,
      dependsOn,
      onError: existing.onError ?? 'fail',
      fallbackStepId: fallbackOf(n, nodes),
    };
  });

  const wfEdges: WorkflowEdge[] = edges.map((e) => ({
    source: e.source,
    target: e.target,
    label: typeof e.label === 'string' ? e.label : undefined,
  }));

  return { name, description, steps, edges: wfEdges };
}

// ── Main Component ────────────────────────────────────────────────────

export function WorkflowBuilder() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const isNew = !id || id === 'new';

  const [wfName, setWfName] = useState('Untitled Workflow');
  const [wfDescription, setWfDescription] = useState('');
  const [isEnabled, setIsEnabled] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);

  const [nodes, setNodes, onNodesChange] = useNodesState<StepNodeType>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const selectedNode = nodes.find((n) => n.id === selectedId);

  // The canvas is filled once per workflow, and only from a fresh answer: a later refetch would
  // discard what was edited since, and saving an outdated copy would revert the newer version.
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const isLoaded = isNew || loadedId === id;
  const {
    data: existingData,
    error: loadError,
    refetch,
  } = useQuery({
    queryKey: ['workflow', id],
    queryFn: () => fetchWorkflow(id!),
    enabled: !isLoaded,
    gcTime: 0,
  });

  useEffect(() => {
    if (isLoaded || !existingData) return;
    const def = existingData.definition;
    setWfName(def.name);
    setWfDescription(def.description ?? '');
    setIsEnabled(def.isEnabled);
    const { nodes: n, edges: e } = definitionToFlow(def.steps, def.edges);
    setNodes(n);
    setEdges(e);
    setLoadedId(id ?? null);
  }, [isLoaded, existingData, id, setNodes, setEdges]);

  const handleRollback = () => {
    void queryClient.resetQueries({ queryKey: ['workflow', id] });
    setLoadedId(null);
  };

  const updateStep = (stepId: string, change: Partial<StepNodeType['data']>) => {
    setNodes((nds) =>
      nds.map((n) => (n.id === stepId ? { ...n, data: { ...n.data, ...change } } : n))
    );
  };

  const onConnect = useCallback(
    (connection: Connection) => {
      setEdges((eds) => addEdge({ ...connection, animated: true }, eds));
    },
    [setEdges]
  );

  // Save mutation
  const saveMutation = useMutation({
    mutationFn: async () => {
      const payload = flowToDefinition(nodes, edges, wfName, wfDescription);
      payload.isEnabled = isEnabled;
      if (isNew) {
        return createWorkflow(payload);
      } else {
        return updateWorkflow(id, payload);
      }
    },
    onSuccess: (result) => {
      setToast('Saved successfully');
      void queryClient.invalidateQueries({ queryKey: ['workflows'] });
      if (isNew && result.definition?.id) {
        // The canvas already shows this workflow.
        setLoadedId(result.definition.id);
        void navigate(`/workflows/${result.definition.id}/builder`, { replace: true });
      }
      setTimeout(() => {
        setToast(null);
      }, 3000);
    },
    onError: (err) => {
      setToast(err instanceof Error ? err.message : 'Save failed');
      setTimeout(() => {
        setToast(null);
      }, 4000);
    },
  });

  // Run mutation
  const runMutation = useMutation({
    mutationFn: async () => {
      if (isNew) throw new Error('Save the workflow first before running');
      return triggerWorkflow(id);
    },
    onSuccess: (result) => {
      void navigate(`/workflows/runs/${result.run.id}`);
    },
    onError: (err) => {
      setToast(err instanceof Error ? err.message : 'Failed to run');
      setTimeout(() => {
        setToast(null);
      }, 4000);
    },
  });

  // Add a new step node by dragging from palette
  function addStepNode(type: string, label: string) {
    const newId = `${type}-${Date.now()}`;
    const newNode: StepNodeType = {
      id: newId,
      type: 'step',
      position: { x: 100 + nodes.length * 20, y: 100 + nodes.length * 20 },
      data: {
        label,
        type,
        stepData: {
          id: newId,
          type,
          name: label,
          config: RUNNABLE[type] ?? {},
          dependsOn: [],
          onError: 'fail',
        },
      },
    };
    setNodes((nds) => [...nds, newNode]);
  }

  if (!isLoaded && loadError) {
    return (
      <div role="alert" className="flex flex-col items-center justify-center h-64 gap-3 text-sm">
        <p>The workflow could not be loaded: {loadError.message}</p>
        <button
          onClick={() => void refetch()}
          className="px-3 py-1.5 rounded-md border hover:bg-muted/50 transition-colors"
        >
          Try again
        </button>
      </div>
    );
  }

  if (!isLoaded) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const configText =
    selectedNode?.data.configText ??
    JSON.stringify(selectedNode?.data.stepData?.config ?? {}, null, 2);
  const configIsValid = parseConfig(configText) !== null;

  // Not a step that this one waits for: the server refuses a workflow that goes in a circle.
  const others = nodes.filter((n) => n.id !== selectedId);
  const fallbackChoices = selectedNode
    ? others.filter((n) => !closesCycle(selectedNode.id, n.id, stepOrder(others, edges)))
    : [];

  return (
    <div className="flex flex-col h-[calc(100vh-100px)] sm:h-[calc(100vh-140px)]">
      {/* Top bar */}
      <div className="flex flex-wrap items-center gap-3 px-4 py-3 border-b bg-card shrink-0">
        <button
          onClick={() => void navigate('/workflows')}
          aria-label="Back to the workflows"
          className="p-1.5 rounded-md hover:bg-muted/50 transition-colors"
        >
          <ChevronLeft className="w-4 h-4" />
        </button>
        <input
          value={wfName}
          onChange={(e) => {
            setWfName(e.target.value);
          }}
          className="flex-1 max-w-xs px-3 py-1.5 rounded-md border bg-background text-sm font-medium focus:outline-hidden focus:ring-2 focus:ring-primary"
          placeholder="Workflow name"
          aria-label="Workflow name"
        />
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            checked={isEnabled}
            onChange={(e) => {
              setIsEnabled(e.target.checked);
            }}
            className="rounded-sm"
          />
          Enabled
        </label>
        <div className="flex items-center gap-2 ml-auto">
          {toast && <span className="text-xs text-muted-foreground">{toast}</span>}
          {!isNew && (
            <button
              onClick={() => {
                setShowHistory((v) => !v);
              }}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md border text-sm font-medium transition-colors ${
                showHistory ? 'bg-muted border-primary' : 'hover:bg-muted/50'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              History
            </button>
          )}
          <button
            onClick={() => {
              saveMutation.mutate();
            }}
            disabled={saveMutation.isPending}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md border text-sm font-medium hover:bg-muted/50 disabled:opacity-50 transition-colors"
          >
            {saveMutation.isPending ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Save className="w-3.5 h-3.5" />
            )}
            Save
          </button>
          <button
            onClick={() => {
              runMutation.mutate();
            }}
            disabled={runMutation.isPending || isNew}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 disabled:opacity-50 transition-colors"
          >
            {runMutation.isPending ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Play className="w-3.5 h-3.5" />
            )}
            Run
          </button>
        </div>
      </div>

      {/* Main area: palette + canvas + config panel */}
      <div className="flex flex-1 min-h-0">
        {/* Left palette */}
        <div className="w-44 border-r bg-card shrink-0 overflow-y-auto p-3 space-y-1">
          <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide mb-2">
            Step Types
          </p>
          {PALETTE.map(({ type, label, icon: Icon, color }) => (
            <button
              key={type}
              onClick={() => {
                addStepNode(type, label);
              }}
              className="w-full flex items-center gap-2 px-3 py-2 rounded-md hover:bg-muted/50 text-sm transition-colors text-left"
            >
              <span className={`p-1 rounded-sm text-xs ${color}`}>
                <Icon className="w-3 h-3" />
              </span>
              {label}
            </button>
          ))}
        </div>

        {/* Center canvas */}
        <div className="flex-1 min-w-0">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            isValidConnection={(c) => !closesCycle(c.source, c.target, stepOrder(nodes, edges))}
            onNodeClick={(_, node) => {
              setSelectedId(node.id);
            }}
            onPaneClick={() => {
              setSelectedId(null);
            }}
            nodeTypes={nodeTypes}
            fitView
            nodeDragThreshold={0}
          >
            <Background />
            <Controls />
            <MiniMap />
          </ReactFlow>
        </div>

        {/* Right config panel */}
        {selectedNode && (
          <div className="w-72 border-l bg-card shrink-0 overflow-y-auto p-4 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-medium text-sm">Step Config</h3>
              <button
                onClick={() => {
                  setSelectedId(null);
                }}
                aria-label="Close"
                className="p-1 rounded-sm hover:bg-muted/50"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="text-xs font-medium text-muted-foreground">ID</label>
                <p className="text-xs mt-0.5 font-mono text-muted-foreground">{selectedNode.id}</p>
              </div>

              <div>
                <label className="text-xs font-medium text-muted-foreground">Type</label>
                <span
                  className={`block w-fit mt-0.5 px-2 py-0.5 rounded-sm text-xs font-medium ${stepTypeColor(selectedNode.data.type)}`}
                >
                  {selectedNode.data.type}
                </span>
              </div>

              <div>
                <label htmlFor="step-name" className="text-xs font-medium text-muted-foreground">
                  Name
                </label>
                <input
                  id="step-name"
                  value={selectedNode.data.label ?? ''}
                  onChange={(e) => {
                    updateStep(selectedNode.id, { label: e.target.value });
                  }}
                  className="mt-1 w-full px-2 py-1.5 rounded-sm border bg-background text-sm focus:outline-hidden focus:ring-1 focus:ring-primary"
                />
              </div>

              <div>
                <label htmlFor="step-config" className="text-xs font-medium text-muted-foreground">
                  Config (JSON)
                </label>
                <textarea
                  id="step-config"
                  rows={6}
                  value={configText}
                  aria-invalid={!configIsValid}
                  onChange={(e) => {
                    updateStep(selectedNode.id, { configText: e.target.value });
                  }}
                  className="mt-1 w-full px-2 py-1.5 rounded-sm border bg-background text-xs font-mono focus:outline-hidden focus:ring-1 focus:ring-primary resize-none"
                />
                {!configIsValid && (
                  <p role="alert" className="mt-1 text-xs text-destructive">
                    Not a JSON object
                  </p>
                )}
              </div>

              <div>
                <label
                  htmlFor="step-on-error"
                  className="text-xs font-medium text-muted-foreground"
                >
                  On Error
                </label>
                <select
                  id="step-on-error"
                  value={selectedNode.data.stepData?.onError ?? 'fail'}
                  onChange={(e) => {
                    updateStep(selectedNode.id, {
                      stepData: { ...selectedNode.data.stepData, onError: e.target.value },
                    });
                  }}
                  className="mt-1 w-full px-2 py-1.5 rounded-sm border bg-background text-sm focus:outline-hidden focus:ring-1 focus:ring-primary"
                >
                  <option value="fail">Fail</option>
                  <option value="continue">Continue</option>
                  <option value="skip">Skip</option>
                  <option value="fallback">Fallback</option>
                </select>
              </div>

              {selectedNode.data.stepData?.onError === 'fallback' && (
                <div>
                  <label
                    htmlFor="step-fallback"
                    className="text-xs font-medium text-muted-foreground"
                  >
                    Fallback Step
                  </label>
                  <select
                    id="step-fallback"
                    value={fallbackOf(selectedNode, nodes) ?? ''}
                    onChange={(e) => {
                      updateStep(selectedNode.id, {
                        stepData: {
                          ...selectedNode.data.stepData,
                          fallbackStepId: e.target.value || undefined,
                        },
                      });
                    }}
                    className="mt-1 w-full px-2 py-1.5 rounded-sm border bg-background text-sm focus:outline-hidden focus:ring-1 focus:ring-primary"
                  >
                    <option value="">None (the workflow fails)</option>
                    {fallbackChoices.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.data.label}
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-xs text-muted-foreground">
                    It runs only when a step falls back to it.
                  </p>
                </div>
              )}

              <button
                onClick={() => {
                  setNodes((nds) => nds.filter((n) => n.id !== selectedNode.id));
                  setEdges((eds) =>
                    eds.filter((e) => e.source !== selectedNode.id && e.target !== selectedNode.id)
                  );
                  setSelectedId(null);
                }}
                className="w-full px-3 py-1.5 rounded-md border border-destructive text-destructive text-sm hover:bg-destructive/10 transition-colors"
              >
                Delete Step
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Version history drawer */}
      {showHistory && id && (
        <div className="border-t bg-card shrink-0 overflow-y-auto max-h-[40vh] p-4">
          <Suspense
            fallback={<div className="text-sm text-muted-foreground">Loading history...</div>}
          >
            <WorkflowVersionHistory workflowId={id} onRollback={handleRollback} />
          </Suspense>
        </div>
      )}
    </div>
  );
}
