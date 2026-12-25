import { useState, useCallback } from 'react';
import { useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Shield, Activity, Server, Database, Cpu, Network, Link, ChevronDown } from 'lucide-react';
import { fetchHealth, fetchMetrics, fetchAuditStats, fetchMcpServers } from '../../api/client';
import type { MetricsSnapshot, HealthStatus, McpServerConfig } from '../../types';
import { figure } from '../../utils/figure';

interface NodeDef {
  id: string;
  label: string;
  icon: React.ReactNode;
}

const NODE_DEFS: NodeDef[] = [
  { id: 'agent', label: 'Agent Core', icon: <Shield className="w-4 h-4" /> },
  { id: 'tasks', label: 'Task Queue', icon: <Activity className="w-4 h-4" /> },
  { id: 'database', label: 'Postgres', icon: <Server className="w-4 h-4" /> },
  { id: 'audit', label: 'Audit Chain', icon: <Database className="w-4 h-4" /> },
  { id: 'resources', label: 'Memory', icon: <Cpu className="w-4 h-4" /> },
  { id: 'security', label: 'Security', icon: <Network className="w-4 h-4" /> },
  { id: 'mcp', label: 'MCP Servers', icon: <Link className="w-4 h-4" /> },
];

type NodeStatus = 'ok' | 'warning' | 'error' | 'unknown';

function getNodeStatus(
  nodeId: string,
  health?: HealthStatus,
  metrics?: MetricsSnapshot,
  mcpServers?: McpServerConfig[]
): NodeStatus {
  const check = (ok: boolean | undefined): NodeStatus =>
    ok === undefined ? 'unknown' : ok ? 'ok' : 'error';
  // A figure that is not measured says nothing about the node
  const below = (value: number | null | undefined, limit: number): NodeStatus =>
    value == null ? 'unknown' : value > limit ? 'warning' : 'ok';
  switch (nodeId) {
    case 'agent':
      return health ? check(health.status === 'ok') : 'unknown';
    case 'tasks':
      return below(metrics?.tasks?.queueDepth, 10);
    case 'database':
      return check(health?.checks?.database);
    case 'audit':
      return check(health?.checks?.auditChain);
    case 'resources':
      return below(metrics?.resources?.memoryPercent, 80);
    case 'security':
      return below(metrics?.security?.injectionAttemptsTotal, 0);
    case 'mcp': {
      if (!mcpServers) return 'unknown';
      if (mcpServers.length === 0) return 'warning';
      return mcpServers.some((s) => s.enabled) ? 'ok' : 'error';
    }
    default:
      return 'ok';
  }
}

const NODE_STATUS_BADGE: Record<
  NodeStatus,
  { className: string; label: string; iconClassName: string }
> = {
  ok: { className: 'badge-success', label: 'OK', iconClassName: 'text-green-500' },
  warning: { className: 'badge-warning', label: 'Warning', iconClassName: 'text-warning' },
  error: { className: 'badge-error', label: 'Error', iconClassName: 'text-destructive' },
  unknown: {
    className: 'bg-muted text-muted-foreground',
    label: 'Unknown',
    iconClassName: 'text-muted-foreground',
  },
};

function DetailRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <>
      <span className="text-muted-foreground text-xs">{label}</span>
      <span className="text-sm font-medium">{value}</span>
    </>
  );
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms.toFixed(0)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

const percent = (share: number) => `${(share * 100).toFixed(1)}%`;
const megabytes = (value: number) => `${value.toFixed(1)} MB`;
const usd = (value: number) => `$${value.toFixed(4)}`;

function formatNodeUptime(ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  if (hours > 24) {
    const days = Math.floor(hours / 24);
    return `${days}d ${hours % 24}h`;
  }
  return `${hours}h ${minutes}m`;
}

function NodePanel({
  def,
  health,
  metrics,
  auditStats,
  mcpServers,
  expanded,
  onToggle,
}: {
  def: NodeDef;
  health?: HealthStatus;
  metrics?: MetricsSnapshot;
  auditStats?: {
    totalEntries: number;
    oldestEntry?: number;
    lastVerification?: number;
    chainValid: boolean | null;
    dbSizeEstimateMb?: number | null;
  };
  mcpServers?: McpServerConfig[];
  expanded: boolean;
  onToggle: () => void;
}) {
  const status = getNodeStatus(def.id, health, metrics, mcpServers);
  const badge = NODE_STATUS_BADGE[status];
  // null: not verified yet; undefined: the status could not be read
  const chainValid = auditStats?.chainValid;

  const renderDetails = () => {
    switch (def.id) {
      case 'agent':
        return (
          <>
            <DetailRow label="Status" value={health?.status ?? 'unknown'} />
            <DetailRow label="Version" value={health?.version ?? '-'} />
            <DetailRow
              label="Uptime"
              value={health?.uptime ? formatNodeUptime(health.uptime) : '-'}
            />
            <DetailRow label="Active Tasks" value={figure(metrics?.tasks?.inProgress)} />
            <DetailRow label="Queue Depth" value={figure(metrics?.tasks?.queueDepth)} />
            <DetailRow label="Success Rate" value={figure(metrics?.tasks?.successRate, percent)} />
          </>
        );
      case 'tasks':
        return (
          <>
            <DetailRow label="Queue Depth" value={figure(metrics?.tasks?.queueDepth)} />
            <DetailRow label="In Progress" value={figure(metrics?.tasks?.inProgress)} />
            <DetailRow label="Total Tasks" value={figure(metrics?.tasks?.total)} />
            <DetailRow label="Success Rate" value={figure(metrics?.tasks?.successRate, percent)} />
            <DetailRow label="Failure Rate" value={figure(metrics?.tasks?.failureRate, percent)} />
            <DetailRow
              label="Avg Duration"
              value={figure(metrics?.tasks?.avgDurationMs, formatDuration)}
            />
            <DetailRow
              label="P95 Duration"
              value={figure(metrics?.tasks?.p95DurationMs, formatDuration)}
            />
            <DetailRow
              label="P99 Duration"
              value={figure(metrics?.tasks?.p99DurationMs, formatDuration)}
            />
          </>
        );
      case 'database':
        return (
          <>
            <DetailRow
              label="Connection"
              value={
                health?.checks?.database === undefined
                  ? 'Unknown'
                  : health.checks.database
                    ? 'Connected'
                    : 'Down'
              }
            />
            <DetailRow label="Audit Entries" value={auditStats?.totalEntries ?? '-'} />
            <DetailRow
              label="Chain Valid"
              value={chainValid == null ? 'Unknown' : chainValid ? 'Yes' : 'No'}
            />
            <DetailRow
              label="Last Verification"
              value={
                !auditStats
                  ? '-'
                  : auditStats.lastVerification
                    ? new Date(auditStats.lastVerification).toLocaleString()
                    : 'Never'
              }
            />
            <DetailRow
              label="DB Size"
              value={
                auditStats?.dbSizeEstimateMb != null
                  ? auditStats.dbSizeEstimateMb >= 1024
                    ? `${(auditStats.dbSizeEstimateMb / 1024).toFixed(2)} GB`
                    : auditStats.dbSizeEstimateMb >= 1
                      ? `${auditStats.dbSizeEstimateMb.toFixed(1)} MB`
                      : `${(auditStats.dbSizeEstimateMb * 1024).toFixed(0)} KB`
                  : '-'
              }
            />
          </>
        );
      case 'audit':
        return (
          <>
            <DetailRow
              label="Chain Status"
              value={chainValid == null ? 'Unknown' : chainValid ? 'Valid' : 'Invalid'}
            />
            <DetailRow label="Total Entries" value={auditStats?.totalEntries ?? '-'} />
            <DetailRow
              label="Oldest Entry"
              value={
                auditStats?.oldestEntry ? new Date(auditStats.oldestEntry).toLocaleString() : '-'
              }
            />
            <DetailRow
              label="Last Verification"
              value={
                !auditStats
                  ? '-'
                  : auditStats.lastVerification
                    ? new Date(auditStats.lastVerification).toLocaleString()
                    : 'Never'
              }
            />
            <DetailRow
              label="DB Size"
              value={
                auditStats?.dbSizeEstimateMb != null
                  ? auditStats.dbSizeEstimateMb >= 1024
                    ? `${(auditStats.dbSizeEstimateMb / 1024).toFixed(2)} GB`
                    : auditStats.dbSizeEstimateMb >= 1
                      ? `${auditStats.dbSizeEstimateMb.toFixed(1)} MB`
                      : `${(auditStats.dbSizeEstimateMb * 1024).toFixed(0)} KB`
                  : '-'
              }
            />
          </>
        );
      case 'resources': {
        const r = metrics?.resources;
        return (
          <>
            <DetailRow label="Memory Used" value={figure(r?.memoryUsedMb, megabytes)} />
            <DetailRow
              label="Memory Limit"
              value={figure(r?.memoryLimitMb, (v) => `${v.toFixed(0)} MB`)}
            />
            <DetailRow
              label="Memory %"
              value={figure(r?.memoryPercent, (v) => `${v.toFixed(1)}%`)}
            />
            <DetailRow label="CPU %" value={figure(r?.cpuPercent, (v) => `${v.toFixed(1)}%`)} />
            <DetailRow label="Disk Used" value={figure(r?.diskUsedMb, megabytes)} />
            <DetailRow label="Tokens Today" value={figure(r?.tokensUsedToday)} />
            <DetailRow label="Cached Tokens" value={figure(r?.tokensCachedToday)} />
            <DetailRow label="API Calls" value={figure(r?.apiCallsTotal)} />
            <DetailRow label="API Errors" value={figure(r?.apiErrorsTotal)} />
            <DetailRow label="API Latency" value={figure(r?.apiLatencyAvgMs, formatDuration)} />
            <DetailRow label="Cost Today" value={figure(r?.costUsdToday, usd)} />
            <DetailRow label="Cost Month" value={figure(r?.costUsdMonth, usd)} />
          </>
        );
      }
      case 'security': {
        const s = metrics?.security;
        return (
          <>
            <DetailRow label="Auth Attempts" value={figure(s?.authAttemptsTotal)} />
            <DetailRow label="Auth Success" value={figure(s?.authSuccessTotal)} />
            <DetailRow label="Auth Failures" value={figure(s?.authFailuresTotal)} />
            <DetailRow label="Active Sessions" value={figure(s?.activeSessions)} />
            <DetailRow label="Blocked Requests" value={figure(s?.blockedRequestsTotal)} />
            <DetailRow label="Injection Attempts" value={figure(s?.injectionAttemptsTotal)} />
            <DetailRow label="Rate Limit Hits" value={figure(s?.rateLimitHitsTotal)} />
            {s?.eventsBySeverity && Object.keys(s.eventsBySeverity).length > 0 && (
              <DetailRow
                label="Events by Severity"
                value={Object.entries(s.eventsBySeverity)
                  .map(([k, v]) => `${k}: ${v}`)
                  .join(', ')}
              />
            )}
          </>
        );
      }
      case 'mcp': {
        const servers = mcpServers ?? [];
        const enabled = servers.filter((s) => s.enabled).length;
        return (
          <>
            <DetailRow
              label="Enabled / Total"
              value={figure(mcpServers?.length, (total) => `${enabled} / ${total}`)}
            />
            {servers.map((s) => (
              <DetailRow
                key={s.id}
                label={s.name}
                value={
                  <span className="flex items-center gap-2">
                    <span
                      className={`inline-block w-2 h-2 rounded-full ${s.enabled ? 'bg-green-500' : 'bg-muted-foreground'}`}
                    />
                    {s.transport}
                    {s.description ? ` — ${s.description}` : ''}
                  </span>
                }
              />
            ))}
          </>
        );
      }
      default:
        return null;
    }
  };

  return (
    <div className="card">
      <button
        onClick={onToggle}
        className="w-full flex items-center justify-between p-4 text-left hover:bg-muted/30 transition-colors"
      >
        <div className="flex items-center gap-3">
          <span className={badge.iconClassName}>{def.icon}</span>
          <span className="font-semibold text-sm">{def.label}</span>
          <span className={`badge ${badge.className} text-xs`}>{badge.label}</span>
        </div>
        <ChevronDown
          className={`w-4 h-4 text-muted-foreground transition-transform ${expanded ? '' : '-rotate-90'}`}
        />
      </button>
      {expanded && (
        <div className="border-t border-border p-4">
          <div className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2">{renderDetails()}</div>
        </div>
      )}
    </div>
  );
}

export function NodeDetailsTab() {
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const nodeParam = params.get('node');

  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(() => {
    return nodeParam ? new Set([nodeParam]) : new Set<string>();
  });

  const toggleNode = useCallback((id: string) => {
    setExpandedNodes((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const { data: health } = useQuery({
    queryKey: ['health'],
    queryFn: fetchHealth,
    refetchInterval: 5000,
  });

  const { data: metrics } = useQuery({
    queryKey: ['metrics'],
    queryFn: fetchMetrics,
    refetchInterval: 5000,
  });

  const { data: auditStats } = useQuery({
    queryKey: ['audit-stats'],
    queryFn: fetchAuditStats,
    refetchInterval: 15000,
  });

  const { data: mcpData } = useQuery({
    queryKey: ['mcpServers'],
    queryFn: fetchMcpServers,
    refetchInterval: 30000,
  });

  const mcpServers = mcpData?.servers;

  return (
    <div className="space-y-6">
      <div>
        <h3 className="font-semibold">System</h3>
        <p className="text-xs text-muted-foreground mt-1">Status for each system component</p>
      </div>
      <div className="space-y-3">
        {NODE_DEFS.map((def) => (
          <NodePanel
            key={def.id}
            def={def}
            health={health}
            metrics={metrics}
            auditStats={auditStats}
            mcpServers={mcpServers}
            expanded={expandedNodes.has(def.id)}
            onToggle={() => {
              toggleNode(def.id);
            }}
          />
        ))}
      </div>
    </div>
  );
}
