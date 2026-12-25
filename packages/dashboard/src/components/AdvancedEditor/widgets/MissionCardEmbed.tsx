/**
 * MissionCardEmbed — Reusable Mission Control card renderer for the canvas workspace.
 *
 * Shows a short form of a Mission Control card, with the data it needs fetched via React Query.
 */

import { memo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  fetchHealth,
  fetchHeartbeatStatus,
  fetchMcpServers,
  fetchMetrics,
  fetchPersonalities,
  fetchRecentWorkflowRuns,
} from '../../../api/client';
import type { HealthStatus } from '../../../types';
import type { MissionCardId } from '../../MissionControl/registry';
import { CARD_REGISTRY } from '../../MissionControl/registry';
import { formatUptime } from '../../metrics/shared';

interface MissionCardEmbedProps {
  cardId: MissionCardId;
}

export const MissionCardEmbed = memo(function MissionCardEmbed({ cardId }: MissionCardEmbedProps) {
  const cardDef = CARD_REGISTRY.find((c) => c.id === cardId);

  if (!cardDef) {
    return (
      <div className="flex items-center justify-center h-full text-xs text-muted-foreground p-4">
        Unknown card: {cardId}
      </div>
    );
  }

  const Summary = SUMMARIES[cardId];
  return (
    <div className="flex flex-col h-full overflow-auto">
      <div className="px-3 py-2 border-b bg-muted/30">
        <div className="text-xs font-medium">{cardDef.label}</div>
        <div className="text-[10px] text-muted-foreground">{cardDef.description}</div>
      </div>
      <div className="flex-1 p-3 text-xs">
        {Summary ? (
          <Summary />
        ) : (
          <div className="text-muted-foreground">Open Mission Control for the full view.</div>
        )}
      </div>
    </div>
  );
});

const REFRESH_MS = 15_000;

const useMetrics = () =>
  useQuery({ queryKey: ['metrics-embed'], queryFn: fetchMetrics, refetchInterval: REFRESH_MS });

const useHealth = () =>
  useQuery({ queryKey: ['health'], queryFn: fetchHealth, refetchInterval: REFRESH_MS });

/** How many personalities are active; undefined while that is not known. */
function useActiveAgents(): number | undefined {
  const { data } = useQuery({
    queryKey: ['personalities'],
    queryFn: fetchPersonalities,
    refetchInterval: REFRESH_MS,
  });
  return data?.personalities.filter((p) => p.isActive).length;
}

const SUMMARIES: Partial<Record<MissionCardId, () => React.ReactNode>> = {
  'kpi-bar': KpiSummary,
  'resource-monitoring': ResourceSummary,
  'active-tasks': TasksSummary,
  'workflow-runs': WorkflowSummary,
  'agent-health': AgentSummary,
  'system-health': SystemSummary,
  'cost-breakdown': CostSummary,
};

function KpiSummary() {
  const { data: metrics } = useMetrics();
  const { data: health } = useHealth();
  return (
    <div className="grid grid-cols-2 gap-2">
      <Stat label="Active Tasks" value={metrics?.tasks.inProgress} />
      <Stat label="Active Agents" value={useActiveAgents()} />
      <Stat label="Tokens Today" value={metrics?.resources.tokensUsedToday} />
      <Stat label="Uptime" value={health?.uptime ? formatUptime(health.uptime) : undefined} />
    </div>
  );
}

function ResourceSummary() {
  const { data, error } = useMetrics();
  if (error) return <Failed error={error} />;
  const r = data?.resources;
  return (
    <div className="grid grid-cols-2 gap-2">
      <Stat label="CPU" value={format(r?.cpuPercent, (n) => `${n.toFixed(1)}%`)} />
      <Stat label="Memory" value={format(r?.memoryPercent, (n) => `${n.toFixed(1)}%`)} />
      <Stat label="Tokens Today" value={r?.tokensUsedToday} />
      <Stat label="API Calls" value={r?.apiCallsTotal} />
    </div>
  );
}

function TasksSummary() {
  const navigate = useNavigate();
  const { data, error } = useMetrics();
  if (error) return <Failed error={error} />;
  return (
    <div className="space-y-1">
      <Stat label="Running" value={data?.tasks.inProgress} />
      <Stat label="Queued" value={data?.tasks.queueDepth} />
      <More label="View all tasks" onClick={() => void navigate('/tasks')} />
    </div>
  );
}

function WorkflowSummary() {
  const navigate = useNavigate();
  const { data, error } = useQuery({
    queryKey: ['workflow-runs-embed'],
    queryFn: () => fetchRecentWorkflowRuns(100),
    refetchInterval: REFRESH_MS,
  });
  if (error) return <Failed error={error} />;
  const midnight = new Date().setHours(0, 0, 0, 0);
  const count = (statuses: string[], since = 0) =>
    data?.runs.filter((r) => statuses.includes(r.status) && r.createdAt >= since).length;
  return (
    <div className="space-y-1">
      <Stat label="Running" value={count(['running', 'pending'])} />
      <Stat label="Completed Today" value={count(['completed'], midnight)} />
      <Stat label="Failed Today" value={count(['failed'], midnight)} />
      <More label="View workflows" onClick={() => void navigate('/workflows')} />
    </div>
  );
}

function AgentSummary() {
  const { data } = useQuery({
    queryKey: ['heartbeatStatus'],
    queryFn: fetchHeartbeatStatus,
    refetchInterval: REFRESH_MS,
  });
  return (
    <div className="space-y-1">
      <Stat label="Active Agents" value={useActiveAgents()} />
      <Stat label="Heartbeat" value={data && (data.running ? 'Running' : 'Stopped')} />
    </div>
  );
}

const HEALTH_LABELS: Record<HealthStatus['status'], string> = {
  ok: 'Healthy',
  degraded: 'Degraded',
  error: 'Unreachable',
};

function SystemSummary() {
  const { data: health } = useHealth();
  const { data: mcp } = useQuery({
    queryKey: ['mcpServers'],
    queryFn: fetchMcpServers,
    refetchInterval: REFRESH_MS,
  });
  const enabled = mcp?.servers.filter((s) => s.enabled).length;
  return (
    <div className="space-y-1">
      <Stat label="Status" value={health && HEALTH_LABELS[health.status]} />
      <Stat label="MCP Servers" value={mcp && `${enabled} of ${mcp.servers.length} enabled`} />
    </div>
  );
}

function CostSummary() {
  const { data, error } = useMetrics();
  if (error) return <Failed error={error} />;
  const r = data?.resources;
  return (
    <div className="space-y-1">
      <Stat label="Spend Today" value={format(r?.costUsdToday, (n) => `$${n.toFixed(2)}`)} />
      <Stat label="Spend This Month" value={format(r?.costUsdMonth, (n) => `$${n.toFixed(2)}`)} />
      <Stat label="Tokens Today" value={r?.tokensUsedToday} />
    </div>
  );
}

function Failed({ error }: { error: Error }) {
  return (
    <p role="alert" className="text-destructive">
      The metrics could not be loaded: {error.message}
    </p>
  );
}

function More({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button className="text-primary text-[10px] hover:underline mt-1" onClick={onClick}>
      {label}
    </button>
  );
}

/** The server sends null for a figure it has not measured. */
function format(value: number | null | undefined, text: (n: number) => string) {
  return value == null ? undefined : text(value);
}

function Stat({ label, value }: { label: string; value: string | number | null | undefined }) {
  return (
    <div>
      <div className="text-[10px] text-muted-foreground">{label}</div>
      <div className="text-sm font-medium">{value ?? '-'}</div>
    </div>
  );
}
