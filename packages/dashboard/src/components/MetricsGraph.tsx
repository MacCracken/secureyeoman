/**
 * Metrics Graph Component
 *
 * Visualizes system activity using ReactFlow
 */

import { useMemo } from 'react';
import {
  Background,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Shield, Activity, Database, Cpu, Network, Server, Link } from 'lucide-react';
import type { MetricsSnapshot, HealthStatus, McpServerConfig } from '../types';
import { above, figure } from '../utils/figure';

interface MetricsGraphProps {
  metrics?: MetricsSnapshot;
  health?: HealthStatus;
  mcpServers?: McpServerConfig[];
  onNodeClick?: (nodeId: string) => void;
}

type SystemNodeType = Node<{
  label: string;
  value: string | number;
  icon: React.ReactNode;
  status: 'ok' | 'warning' | 'error' | 'unknown';
}>;

// Custom node component with explicit handles for all four sides
function SystemNode({ data }: NodeProps<SystemNodeType>) {
  const statusColor = {
    ok: 'bg-success/20 border-success',
    warning: 'bg-warning/20 border-warning',
    error: 'bg-destructive/20 border-destructive',
    unknown: 'bg-muted border-border',
  }[data.status];

  return (
    <div
      className={`px-3 py-2 sm:px-4 sm:py-3 rounded-lg border-2 ${statusColor} min-w-[120px] sm:min-w-[140px] cursor-pointer`}
    >
      <Handle type="target" position={Position.Left} style={{ visibility: 'hidden' }} />
      <Handle type="source" position={Position.Right} style={{ visibility: 'hidden' }} />
      <Handle type="target" position={Position.Top} id="top" style={{ visibility: 'hidden' }} />
      <Handle
        type="source"
        position={Position.Bottom}
        id="bottom"
        style={{ visibility: 'hidden' }}
      />
      <div className="flex items-center gap-2 mb-1">
        <div className="text-muted-foreground">{data.icon}</div>
        <span className="text-[10px] sm:text-xs font-medium text-muted-foreground">
          {data.label}
        </span>
      </div>
      <div className="text-base sm:text-lg font-bold">{data.value}</div>
    </div>
  );
}

const nodeTypes: NodeTypes = {
  system: SystemNode,
};

const CORE_LABELS: Record<HealthStatus['status'], string> = {
  ok: 'Online',
  degraded: 'Degraded',
  error: 'Unreachable',
};

/** Undefined: not known */
const checkStatus = (ok: boolean | undefined) =>
  ok === undefined ? 'unknown' : ok ? 'ok' : 'error';
const checkColor = (ok: boolean | undefined) =>
  ok === undefined ? '#6b7280' : ok ? '#22c55e' : '#ef4444';

export function MetricsGraph({ metrics, health, mcpServers, onNodeClick }: MetricsGraphProps) {
  const dbConnected = health?.checks?.database;
  const auditValid = health?.checks?.auditChain;
  const core = health?.status;
  const enabledMcp = mcpServers?.filter((s) => s.enabled).length ?? 0;
  const totalMcp = mcpServers?.length;

  const { nodes, edges } = useMemo(() => {
    const inProgress = metrics?.tasks?.inProgress;
    const queueDepth = metrics?.tasks?.queueDepth;
    const memoryPercent = metrics?.resources?.memoryPercent;
    const injections = metrics?.security?.injectionAttemptsTotal;
    const threats = [metrics?.security?.blockedRequestsTotal, injections].filter((v) => v != null);

    const nodes: SystemNodeType[] = [
      // Central Agent Node
      {
        id: 'agent',
        type: 'system',
        position: { x: 280, y: 150 },
        data: {
          label: 'Agent Core',
          value:
            core === 'ok' && inProgress != null
              ? `${inProgress} active`
              : core
                ? CORE_LABELS[core]
                : 'Unknown',
          icon: <Shield className="w-4 h-4" />,
          status: checkStatus(core && core === 'ok'),
        },
      },
      // Task Queue
      {
        id: 'tasks',
        type: 'system',
        position: { x: 50, y: 50 },
        data: {
          label: 'Task Queue',
          value: figure(queueDepth),
          icon: <Activity className="w-4 h-4" />,
          status: queueDepth == null ? 'unknown' : queueDepth > 10 ? 'warning' : 'ok',
        },
      },
      // Database (Postgres)
      {
        id: 'database',
        type: 'system',
        position: { x: 510, y: 50 },
        data: {
          label: 'Postgres',
          value: dbConnected === undefined ? 'Unknown' : dbConnected ? 'Connected' : 'Down',
          icon: <Server className="w-4 h-4" />,
          status: checkStatus(dbConnected),
        },
      },
      // Audit Chain
      {
        id: 'audit',
        type: 'system',
        position: { x: 510, y: 150 },
        data: {
          label: 'Audit Chain',
          value: figure(metrics?.security?.auditEntriesTotal),
          icon: <Database className="w-4 h-4" />,
          status: checkStatus(auditValid),
        },
      },
      // Resources
      {
        id: 'resources',
        type: 'system',
        position: { x: 50, y: 250 },
        data: {
          label: 'Memory',
          value: figure(metrics?.resources?.memoryUsedMb, (v) => `${v.toFixed(0)} MB`),
          icon: <Cpu className="w-4 h-4" />,
          status: memoryPercent == null ? 'unknown' : memoryPercent > 80 ? 'warning' : 'ok',
        },
      },
      // Security
      {
        id: 'security',
        type: 'system',
        position: { x: 510, y: 250 },
        data: {
          label: 'Security',
          value: figure(threats.length > 0 ? threats.reduce((sum, v) => sum + v, 0) : null),
          icon: <Network className="w-4 h-4" />,
          status: injections == null ? 'unknown' : injections > 0 ? 'warning' : 'ok',
        },
      },
      // MCP Servers
      {
        id: 'mcp',
        type: 'system',
        position: { x: 50, y: 150 },
        data: {
          label: 'MCP Servers',
          value: totalMcp === undefined ? 'Unknown' : `${enabledMcp}/${totalMcp}`,
          icon: <Link className="w-4 h-4" />,
          status:
            totalMcp === undefined
              ? 'unknown'
              : totalMcp === 0
                ? 'warning'
                : enabledMcp > 0
                  ? 'ok'
                  : 'error',
        },
      },
    ];

    const edges: Edge[] = [
      // Tasks → Agent
      {
        id: 'tasks-agent',
        source: 'tasks',
        target: 'agent',
        animated: above(inProgress, 0),
        style: { stroke: '#0ea5e9' },
      },
      // Agent → Database
      {
        id: 'agent-database',
        source: 'agent',
        target: 'database',
        sourceHandle: undefined,
        targetHandle: undefined,
        animated: dbConnected,
        style: { stroke: checkColor(dbConnected), strokeWidth: 2 },
      },
      // Agent → Audit (via database)
      {
        id: 'database-audit',
        source: 'database',
        target: 'audit',
        sourceHandle: 'bottom',
        targetHandle: 'top',
        animated: auditValid && dbConnected,
        style: { stroke: checkColor(auditValid) },
      },
      // MCP → Agent
      {
        id: 'mcp-agent',
        source: 'mcp',
        target: 'agent',
        animated: enabledMcp > 0,
        style: { stroke: enabledMcp > 0 ? '#8b5cf6' : '#6b7280' },
      },
      // Resources → Agent
      {
        id: 'resources-agent',
        source: 'resources',
        target: 'agent',
        sourceHandle: undefined,
        targetHandle: undefined,
        style: { stroke: above(memoryPercent, 80) ? '#f59e0b' : '#6b7280' },
      },
      // Agent → Security
      {
        id: 'agent-security',
        source: 'agent',
        target: 'security',
        sourceHandle: undefined,
        targetHandle: undefined,
        animated: above(injections, 0),
        style: { stroke: above(injections, 0) ? '#ef4444' : '#f59e0b' },
      },
    ];

    return { nodes, edges };
  }, [metrics, core, dbConnected, auditValid, enabledMcp, totalMcp]);

  return (
    <div className="h-[280px] sm:h-[350px] lg:h-[400px] w-full rounded-lg border bg-muted/20">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodeClick={(_, node) => onNodeClick?.(node.id)}
        fitView
        // React Flow 12+ reads a bare number as pixels; this is the former ratio of 0.2, per side
        fitViewOptions={{ padding: '8.3%' }}
        attributionPosition="bottom-left"
        proOptions={{ hideAttribution: true }}
      >
        <Background color="#888" gap={16} size={1} />
        <Controls showInteractive={false} className="left-1! bottom-1! sm:left-2! sm:bottom-2!" />
        <MiniMap<SystemNodeType>
          nodeColor={(node) => {
            const status = node.data?.status;
            if (status === 'error') return '#ef4444';
            if (status === 'warning') return '#f59e0b';
            if (status === 'unknown') return '#6b7280';
            return '#22c55e';
          }}
          maskColor="rgba(0, 0, 0, 0.1)"
          className="hidden sm:block"
          style={{ width: 90, height: 60 }}
        />
      </ReactFlow>
    </div>
  );
}
