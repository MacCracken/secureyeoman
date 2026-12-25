/**
 * FullMetricsTab — deep-dive charts covering tasks, resources, and security.
 */

import {
  AreaChart,
  Area,
  BarChart,
  Bar,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
} from 'recharts';
import {
  Activity,
  Shield,
  Cpu,
  HardDrive,
  CheckCircle,
  XCircle,
  AlertTriangle,
} from 'lucide-react';
import type { MetricsSnapshot } from '../../types';
import { above, figure } from '../../utils/figure';
import type { useNavigate } from 'react-router-dom';
import { C, TOOLTIP_STYLE, MAX_HISTORY, fmtMs, safePct, EmptyChart } from './shared';
import type { HistoryPoint } from './shared';

const megabytes = (v: number) => `${v.toFixed(0)} MB`;
const thousands = (v: number) => `${(v / 1000).toFixed(1)}k`;

/** What part of the whole, in percent; null when either is not measured or the whole is 0. */
function share(part: number | null | undefined, whole: number | null | undefined): number | null {
  return part != null && whole ? safePct(part, whole) : null;
}

// ── FullMetricsTab ────────────────────────────────────────────────────

export interface FullMetricsTabProps {
  metrics?: MetricsSnapshot;
  history: HistoryPoint[];
  navigate: ReturnType<typeof useNavigate>;
  onViewCosts: () => void;
}

function KpiTile({
  label,
  value,
  sub,
  highlight,
}: {
  label: string;
  value: string | number;
  sub?: string;
  highlight?: 'success' | 'warning' | 'destructive' | 'primary';
}) {
  const valueClass = highlight
    ? {
        success: 'text-success',
        warning: 'text-warning',
        destructive: 'text-destructive',
        primary: 'text-primary',
      }[highlight]
    : '';
  return (
    <div className="card p-3 sm:p-4">
      <p className="text-xs text-muted-foreground truncate">{label}</p>
      <p className={`text-xl font-bold mt-0.5 truncate ${valueClass}`}>{value}</p>
      {sub && <p className="text-xs text-muted-foreground mt-0.5 truncate">{sub}</p>}
    </div>
  );
}

export function FullMetricsTab({ metrics, history }: FullMetricsTabProps) {
  // Figures are null where the server does not measure them, and undefined without an answer
  const { tasks, resources, security } = metrics ?? {};

  // ── Task data ──────────────────────────────────────────────────────
  const TASK_STATUS_COLORS = [C.success, C.destructive, C.primary, C.warning, C.muted, C.purple];

  const taskStatusData = Object.entries(tasks?.byStatus ?? {})
    .filter(([, v]) => v > 0)
    .map(([name, value]) => ({ name, value }));
  const taskStatusTotal = taskStatusData.reduce((s, d) => s + d.value, 0);

  const taskTypeData = Object.entries(tasks?.byType ?? {})
    .filter(([, v]) => v > 0)
    .slice(0, 8)
    .map(([name, value]) => ({ name, value }));

  const durationData = [
    { label: 'Min', value: tasks?.minDurationMs, color: C.success },
    { label: 'Avg', value: tasks?.avgDurationMs, color: C.primary },
    { label: 'p50', value: tasks?.p50DurationMs, color: C.primary },
    { label: 'p95', value: tasks?.p95DurationMs, color: C.warning },
    { label: 'p99', value: tasks?.p99DurationMs, color: C.orange },
    { label: 'Max', value: tasks?.maxDurationMs, color: C.destructive },
  ].filter((d) => d.value != null);
  // Null until a task has finished
  const successRate = tasks?.successRate;

  // ── Resource data ──────────────────────────────────────────────────
  const tokensUsedToday = resources?.tokensUsedToday;
  const tokensLimitDaily = resources?.tokensLimitDaily;
  const tokensUsedPct = share(tokensUsedToday, tokensLimitDaily);

  const { diskUsedMb, diskLimitMb } = resources ?? {};
  const diskPercent =
    diskUsedMb != null && diskLimitMb ? Math.min((diskUsedMb / diskLimitMb) * 100, 100) : null;

  const { apiCallsTotal, apiErrorsTotal, apiLatencyAvgMs } = resources ?? {};
  const apiErrorRate = share(apiErrorsTotal, apiCallsTotal);

  const chainValid = security?.auditChainValid;

  // ── Security data ──────────────────────────────────────────────────
  const { authAttemptsTotal, authSuccessTotal, authFailuresTotal } = security ?? {};
  const authSuccessRate = share(authSuccessTotal, authAttemptsTotal);
  const authData = [
    { name: 'Success', value: authSuccessTotal },
    { name: 'Failures', value: authFailuresTotal },
  ];

  const SEV_COLORS: Record<string, string> = {
    info: C.primary,
    warn: C.warning,
    error: C.orange,
    critical: C.destructive,
  };

  const severityData = Object.entries(security?.eventsBySeverity ?? {})
    .filter(([, v]) => v > 0)
    .map(([name, value]) => ({ name, value, fill: SEV_COLORS[name] ?? C.muted }));
  const severityTotal = severityData.reduce((s, d) => s + d.value, 0);

  const eventTypeData = Object.entries(security?.eventsByType ?? {})
    .filter(([, v]) => v > 0)
    .slice(0, 6)
    .map(([name, value]) => ({ name: name.replace(/_/g, ' '), value }));

  const permDenialRate = share(security?.permissionDenialsTotal, security?.permissionChecksTotal);
  const injections = security?.injectionAttemptsTotal;

  return (
    <div className="space-y-8">
      {/* ── Section 1: Task Performance ─────────────────────────── */}
      <section aria-label="Task Performance">
        <div className="flex items-center gap-3 mb-5">
          <div className="flex items-center gap-2 shrink-0">
            <Activity className="w-4 h-4 text-primary" />
            <h2 className="font-semibold text-sm">Task Performance</h2>
          </div>
          <div className="flex-1 h-px bg-border" />
          {successRate == null ? null : successRate > 0.9 ? (
            <span className="text-xs text-success flex items-center gap-1 shrink-0">
              <CheckCircle className="w-3 h-3" /> SLA Met
            </span>
          ) : (
            <span className="text-xs text-warning flex items-center gap-1 shrink-0">
              <AlertTriangle className="w-3 h-3" /> Below Target
            </span>
          )}
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
          <KpiTile label="Total Tasks" value={figure(tasks?.total)} />
          <KpiTile
            label="In Progress"
            value={figure(tasks?.inProgress)}
            highlight={above(tasks?.inProgress, 0) ? 'primary' : undefined}
          />
          <KpiTile
            label="Success Rate"
            value={figure(successRate, (v) => `${(v * 100).toFixed(1)}%`)}
            highlight={
              successRate == null
                ? undefined
                : successRate > 0.95
                  ? 'success'
                  : successRate > 0.8
                    ? 'warning'
                    : 'destructive'
            }
          />
          <KpiTile label="Avg Duration" value={figure(tasks?.avgDurationMs, fmtMs)} />
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Status distribution — horizontal bars */}
          <div className="card">
            <div className="card-header">
              <h3 className="card-title text-sm">Status Distribution</h3>
              <p className="card-description text-xs">Tasks by current state</p>
            </div>
            <div className="card-content">
              {taskStatusData.length > 0 ? (
                <div className="space-y-3">
                  {taskStatusData.map((item, i) => {
                    const pct = safePct(item.value, taskStatusTotal);
                    return (
                      <div key={item.name} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="capitalize font-medium">{item.name}</span>
                          <span className="font-mono text-muted-foreground">
                            {item.value} <span className="opacity-60">({pct}%)</span>
                          </span>
                        </div>
                        <div className="h-2 bg-muted rounded-full overflow-hidden">
                          <div
                            className="h-full rounded-full transition-all"
                            style={{
                              width: `${pct}%`,
                              backgroundColor: TASK_STATUS_COLORS[i % TASK_STATUS_COLORS.length],
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                  <div className="flex items-center justify-between pt-1.5 border-t text-xs text-muted-foreground">
                    <span>Total</span>
                    <span className="font-mono font-medium text-foreground">
                      {taskStatusTotal.toLocaleString()}
                    </span>
                  </div>
                </div>
              ) : (
                <EmptyChart message="No task data yet" />
              )}
            </div>
          </div>

          {/* Duration percentiles */}
          <div className="card">
            <div className="card-header">
              <h3 className="card-title text-sm">Duration Percentiles</h3>
              <p className="card-description text-xs">Execution time distribution</p>
            </div>
            <div className="card-content">
              {durationData.length > 0 ? (
                <div className="h-[180px]">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={durationData} barSize={30}>
                      <CartesianGrid
                        strokeDasharray="3 3"
                        stroke="#333"
                        opacity={0.1}
                        vertical={false}
                      />
                      <XAxis
                        dataKey="label"
                        tick={{ fontSize: 11 }}
                        tickLine={false}
                        axisLine={false}
                      />
                      <YAxis
                        tick={{ fontSize: 10 }}
                        tickLine={false}
                        axisLine={false}
                        tickFormatter={(v) => fmtMs(v)}
                      />
                      <Tooltip
                        contentStyle={TOOLTIP_STYLE}
                        formatter={(v) => [fmtMs(Number(v)), 'Duration']}
                      />
                      <Bar dataKey="value" radius={[4, 4, 0, 0]}>
                        {durationData.map((d) => (
                          <Cell key={d.label} fill={d.color} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              ) : (
                <EmptyChart message="No finished tasks yet" />
              )}
              <div className="grid grid-cols-3 gap-2 mt-3 pt-2 border-t">
                <div className="text-center">
                  <p className="text-xs text-muted-foreground">p50</p>
                  <p className="text-sm font-mono font-semibold">
                    {figure(tasks?.p50DurationMs, fmtMs)}
                  </p>
                </div>
                <div className="text-center">
                  <p className="text-xs text-muted-foreground">p95</p>
                  <p
                    className={`text-sm font-mono font-semibold ${above(tasks?.p95DurationMs, 5000) ? 'text-warning' : ''}`}
                  >
                    {figure(tasks?.p95DurationMs, fmtMs)}
                  </p>
                </div>
                <div className="text-center">
                  <p className="text-xs text-muted-foreground">p99</p>
                  <p
                    className={`text-sm font-mono font-semibold ${above(tasks?.p99DurationMs, 10_000) ? 'text-destructive' : ''}`}
                  >
                    {figure(tasks?.p99DurationMs, fmtMs)}
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>

        {taskTypeData.length > 0 && (
          <div className="card mt-4">
            <div className="card-header">
              <h3 className="card-title text-sm">Tasks by Type</h3>
              <p className="card-description text-xs">Volume breakdown by task category</p>
            </div>
            <div className="card-content">
              <div className="h-[160px]">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={taskTypeData} layout="vertical" barSize={14}>
                    <CartesianGrid
                      strokeDasharray="3 3"
                      stroke="#333"
                      opacity={0.1}
                      horizontal={false}
                    />
                    <XAxis
                      type="number"
                      tick={{ fontSize: 10 }}
                      tickLine={false}
                      axisLine={false}
                    />
                    <YAxis
                      type="category"
                      dataKey="name"
                      tick={{ fontSize: 11 }}
                      tickLine={false}
                      axisLine={false}
                      width={90}
                    />
                    <Tooltip contentStyle={TOOLTIP_STYLE} />
                    <Bar dataKey="value" name="Count" fill={C.primary} radius={[0, 4, 4, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* ── Section 2: Infrastructure ── */}
      <section aria-label="Infrastructure">
        <div className="flex items-center gap-3 mb-5">
          <div className="flex items-center gap-2 shrink-0">
            <Cpu className="w-4 h-4 text-primary" />
            <h2 className="font-semibold text-sm">Infrastructure</h2>
          </div>
          <div className="flex-1 h-px bg-border" />
          <span className="text-xs text-muted-foreground shrink-0">{history.length} samples</span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
          <KpiTile
            label="CPU"
            value={figure(resources?.cpuPercent, (v) => `${v.toFixed(1)}%`)}
            highlight={
              above(resources?.cpuPercent, 80)
                ? 'destructive'
                : above(resources?.cpuPercent, 60)
                  ? 'warning'
                  : undefined
            }
          />
          <KpiTile
            label="Memory"
            value={figure(resources?.memoryUsedMb, megabytes)}
            sub={
              resources?.memoryPercent == null
                ? undefined
                : `${resources.memoryPercent.toFixed(0)}% used`
            }
          />
          <KpiTile
            label="API Latency"
            value={figure(apiLatencyAvgMs, (v) => `${v.toFixed(0)} ms`)}
            highlight={above(apiLatencyAvgMs, 500) ? 'warning' : undefined}
          />
          <KpiTile
            label="Disk Used"
            value={figure(diskUsedMb, megabytes)}
            highlight={
              above(diskPercent, 90)
                ? 'destructive'
                : above(diskPercent, 70)
                  ? 'warning'
                  : undefined
            }
          />
        </div>

        {/* Full-width CPU + Memory time series */}
        <div className="card mb-4">
          <div className="card-header">
            <h3 className="card-title text-sm">CPU & Memory Over Time</h3>
            <p className="card-description text-xs">
              Live samples — last {MAX_HISTORY} data points
            </p>
          </div>
          <div className="card-content">
            <div className="h-[220px]">
              {history.length > 1 ? (
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={history}>
                    <defs>
                      <linearGradient id="fmCpuGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor={C.primary} stopOpacity={0.25} />
                        <stop offset="95%" stopColor={C.primary} stopOpacity={0} />
                      </linearGradient>
                      <linearGradient id="fmMemGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor={C.success} stopOpacity={0.25} />
                        <stop offset="95%" stopColor={C.success} stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="#333" opacity={0.1} />
                    <XAxis
                      dataKey="time"
                      tick={{ fontSize: 10 }}
                      tickLine={false}
                      axisLine={false}
                      interval="preserveStartEnd"
                    />
                    <YAxis tick={{ fontSize: 10 }} tickLine={false} axisLine={false} />
                    {/* Percent next to megabytes would be a flat line at the bottom */}
                    <YAxis
                      yAxisId="memory"
                      orientation="right"
                      tick={{ fontSize: 10 }}
                      tickLine={false}
                      axisLine={false}
                    />
                    <Tooltip contentStyle={TOOLTIP_STYLE} />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Area
                      type="monotone"
                      dataKey="cpu"
                      name="CPU %"
                      stroke={C.primary}
                      fill="url(#fmCpuGrad)"
                      strokeWidth={2}
                      dot={false}
                    />
                    <Area
                      type="monotone"
                      yAxisId="memory"
                      dataKey="memory"
                      name="Memory MB"
                      stroke={C.success}
                      fill="url(#fmMemGrad)"
                      strokeWidth={2}
                      dot={false}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              ) : (
                <EmptyChart message="Collecting metrics data…" />
              )}
            </div>
          </div>
        </div>

        {/* Token Usage + API Performance */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Token Usage */}
          <div className="card">
            <div className="card-header">
              <h3 className="card-title text-sm">Token Usage</h3>
              <p className="card-description text-xs">Daily consumption — input, output, cached</p>
            </div>
            <div className="card-content space-y-4">
              <div className="grid grid-cols-3 gap-3">
                <div className="p-3 rounded-md bg-muted/30 text-center">
                  <p className="text-xs text-muted-foreground mb-1">Input</p>
                  <p className="text-lg font-bold">
                    {figure(resources?.inputTokensToday, thousands)}
                  </p>
                </div>
                <div className="p-3 rounded-md bg-muted/30 text-center">
                  <p className="text-xs text-muted-foreground mb-1">Output</p>
                  <p className="text-lg font-bold">
                    {figure(resources?.outputTokensToday, thousands)}
                  </p>
                </div>
                <div className="p-3 rounded-md bg-muted/30 text-center">
                  <p className="text-xs text-muted-foreground mb-1">Cached</p>
                  <p className="text-lg font-bold text-success">
                    {figure(resources?.tokensCachedToday, thousands)}
                  </p>
                </div>
              </div>
              {tokensUsedPct !== null && (
                <div>
                  <div className="flex items-center justify-between text-xs mb-1.5">
                    <span className="text-muted-foreground">Daily limit usage</span>
                    <span
                      className={`font-mono ${tokensUsedPct > 80 ? 'text-warning' : 'text-muted-foreground'}`}
                    >
                      {tokensUsedPct}%
                    </span>
                  </div>
                  <div className="h-2 bg-muted rounded-full overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all ${tokensUsedPct > 90 ? 'bg-destructive' : tokensUsedPct > 70 ? 'bg-warning' : 'bg-primary'}`}
                      style={{ width: `${tokensUsedPct}%` }}
                    />
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    {figure(tokensUsedToday)} of {figure(tokensLimitDaily)} tokens
                  </p>
                </div>
              )}
              <div className="flex items-center justify-between pt-2 border-t text-sm">
                <span className="text-xs text-muted-foreground">Total today</span>
                <span className="font-bold font-mono">{figure(tokensUsedToday)}</span>
              </div>
            </div>
          </div>

          {/* API Performance */}
          <div className="card">
            <div className="card-header">
              <h3 className="card-title text-sm">API Performance</h3>
              <p className="card-description text-xs">Call volume, latency, and error rate</p>
            </div>
            <div className="card-content space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <p className="text-xs text-muted-foreground">Total Calls</p>
                  <p className="text-2xl font-bold">{figure(apiCallsTotal)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Avg Latency</p>
                  <p
                    className={`text-2xl font-bold ${above(apiLatencyAvgMs, 500) ? 'text-warning' : ''}`}
                  >
                    {figure(apiLatencyAvgMs, (v) => `${v.toFixed(0)} ms`)}
                  </p>
                </div>
              </div>
              <div>
                <div className="flex items-center justify-between text-xs mb-1.5">
                  <span className="text-muted-foreground">Error rate</span>
                  <span
                    className={`font-mono ${above(apiErrorRate, 5) ? 'text-destructive' : above(apiErrorRate, 1) ? 'text-warning' : 'text-muted-foreground'}`}
                  >
                    {figure(apiErrorRate, (v) => `${v.toFixed(2)}%`)}
                  </span>
                </div>
                <div className="h-2 bg-muted rounded-full overflow-hidden">
                  <div
                    className="h-full bg-destructive rounded-full transition-all"
                    style={{ width: `${apiErrorRate ?? 0}%` }}
                  />
                </div>
                {apiCallsTotal != null && apiErrorsTotal != null && (
                  <p className="text-xs text-muted-foreground mt-1">
                    {figure(apiErrorsTotal)} errors of {figure(apiCallsTotal)} calls
                  </p>
                )}
              </div>
              {diskPercent !== null && (
                <div className="pt-2 border-t">
                  <div className="flex items-center justify-between text-xs mb-1.5">
                    <span className="text-muted-foreground flex items-center gap-1">
                      <HardDrive className="w-3 h-3" /> Disk
                    </span>
                    <span
                      className={`font-mono ${diskPercent > 70 ? 'text-warning' : 'text-muted-foreground'}`}
                    >
                      {diskPercent.toFixed(1)}%
                    </span>
                  </div>
                  <div className="h-2 bg-muted rounded-full overflow-hidden">
                    <div
                      className={`h-full rounded-full ${diskPercent > 90 ? 'bg-destructive' : diskPercent > 70 ? 'bg-warning' : 'bg-primary'}`}
                      style={{ width: `${diskPercent}%` }}
                    />
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    {figure(diskUsedMb, megabytes)} of {figure(diskLimitMb, megabytes)}
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* ── Section 3: Security ── */}
      <section aria-label="Security Metrics">
        <div className="flex items-center gap-3 mb-5">
          <div className="flex items-center gap-2 shrink-0">
            <Shield className="w-4 h-4 text-primary" />
            <h2 className="font-semibold text-sm">Security</h2>
          </div>
          <div className="flex-1 h-px bg-border" />
          {injections == null ? (
            <span className="text-xs text-muted-foreground shrink-0">Threats not measured</span>
          ) : injections > 0 ? (
            <span className="text-xs text-destructive flex items-center gap-1 shrink-0">
              <AlertTriangle className="w-3 h-3" /> Threats Detected
            </span>
          ) : (
            <span className="text-xs text-success flex items-center gap-1 shrink-0">
              <CheckCircle className="w-3 h-3" /> No Active Threats
            </span>
          )}
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
          <KpiTile
            label="Blocked Requests"
            value={figure(security?.blockedRequestsTotal)}
            highlight={above(security?.blockedRequestsTotal, 0) ? 'warning' : undefined}
          />
          <KpiTile
            label="Rate Limit Hits"
            value={figure(security?.rateLimitHitsTotal)}
            highlight={above(security?.rateLimitHitsTotal, 0) ? 'warning' : undefined}
          />
          <KpiTile
            label="Injection Attempts"
            value={figure(injections)}
            highlight={above(injections, 0) ? 'destructive' : undefined}
          />
          <KpiTile label="Active Sessions" value={figure(security?.activeSessions)} />
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Authentication */}
          <div className="card">
            <div className="card-header">
              <h3 className="card-title text-sm">Authentication</h3>
              <p className="card-description text-xs">Login attempts — success vs failure</p>
            </div>
            <div className="card-content space-y-4">
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <p className="text-xs text-muted-foreground">Total</p>
                  <p className="text-2xl font-bold">{figure(authAttemptsTotal)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Success</p>
                  <p className="text-2xl font-bold text-success">{figure(authSuccessTotal)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Failed</p>
                  <p
                    className={`text-2xl font-bold ${above(authFailuresTotal, 0) ? 'text-destructive' : ''}`}
                  >
                    {figure(authFailuresTotal)}
                  </p>
                </div>
              </div>
              <div>
                <div className="flex items-center justify-between text-xs mb-1.5">
                  <span className="text-muted-foreground">Success rate</span>
                  <span
                    className={`font-mono ${authSuccessRate === null ? 'text-muted-foreground' : authSuccessRate < 90 ? 'text-warning' : 'text-success'}`}
                  >
                    {figure(authSuccessRate, (v) => `${v}%`)}
                  </span>
                </div>
                <div className="h-2 bg-muted rounded-full overflow-hidden">
                  <div
                    className="h-full bg-success rounded-full transition-all"
                    style={{ width: `${authSuccessRate ?? 0}%` }}
                  />
                </div>
              </div>
              <div className="h-[100px]">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={authData} barSize={52}>
                    <CartesianGrid
                      strokeDasharray="3 3"
                      stroke="#333"
                      opacity={0.1}
                      vertical={false}
                    />
                    <XAxis
                      dataKey="name"
                      tick={{ fontSize: 12 }}
                      tickLine={false}
                      axisLine={false}
                    />
                    <YAxis tick={{ fontSize: 10 }} tickLine={false} axisLine={false} />
                    <Tooltip contentStyle={TOOLTIP_STYLE} />
                    <Bar dataKey="value" radius={[4, 4, 0, 0]}>
                      <Cell fill={C.success} />
                      <Cell fill={C.destructive} />
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>

          {/* Events by severity — horizontal bars */}
          <div className="card">
            <div className="card-header">
              <h3 className="card-title text-sm">Events by Severity</h3>
              <p className="card-description text-xs">Security event distribution</p>
            </div>
            <div className="card-content">
              {severityData.length > 0 ? (
                <div className="space-y-3">
                  {severityData.map((item) => {
                    const pct = safePct(item.value, severityTotal);
                    return (
                      <div key={item.name} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="capitalize font-medium">{item.name}</span>
                          <span className="font-mono text-muted-foreground">
                            {item.value} <span className="opacity-60">({pct}%)</span>
                          </span>
                        </div>
                        <div className="h-2 bg-muted rounded-full overflow-hidden">
                          <div
                            className="h-full rounded-full"
                            style={{ width: `${pct}%`, backgroundColor: item.fill }}
                          />
                        </div>
                      </div>
                    );
                  })}
                  <div className="flex items-center justify-between pt-1.5 border-t text-xs text-muted-foreground">
                    <span>Total events</span>
                    <span className="font-mono font-medium text-foreground">
                      {severityTotal.toLocaleString()}
                    </span>
                  </div>
                </div>
              ) : (
                <EmptyChart message="No security events recorded" />
              )}
              {eventTypeData.length > 0 && (
                <div className="mt-4 pt-3 border-t">
                  <p className="text-xs text-muted-foreground mb-2">Top event types</p>
                  <div className="space-y-1.5">
                    {eventTypeData.map((item) => (
                      <div key={item.name} className="flex items-center justify-between text-xs">
                        <span className="capitalize text-muted-foreground">{item.name}</span>
                        <span className="font-mono font-medium">{item.value}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Permission checks + Audit trail */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mt-4">
          <div className="card">
            <div className="card-header">
              <h3 className="card-title text-sm">Permission Checks</h3>
              <p className="card-description text-xs">Access control enforcement metrics</p>
            </div>
            <div className="card-content space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <p className="text-xs text-muted-foreground">Total Checks</p>
                  <p className="text-2xl font-bold">{figure(security?.permissionChecksTotal)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Denials</p>
                  <p className="text-2xl font-bold text-warning">
                    {figure(security?.permissionDenialsTotal)}
                  </p>
                </div>
              </div>
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-xs text-muted-foreground">Denial rate</span>
                  <span className="text-xs font-mono font-medium">
                    {figure(permDenialRate, (v) => `${v.toFixed(1)}%`)}
                  </span>
                </div>
                <div className="h-2 bg-muted rounded-full overflow-hidden">
                  <div
                    className="h-full bg-warning rounded-full transition-all"
                    style={{ width: `${permDenialRate ?? 0}%` }}
                  />
                </div>
              </div>
              {eventTypeData.length > 0 && (
                <div className="border-t pt-3">
                  <p className="text-xs text-muted-foreground mb-2">Top event types</p>
                  <div className="space-y-1.5">
                    {eventTypeData.map((item) => (
                      <div key={item.name} className="flex items-center justify-between">
                        <span className="text-xs capitalize text-muted-foreground">
                          {item.name}
                        </span>
                        <span className="text-xs font-medium">{item.value}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <h3 className="card-title text-sm">Audit Trail</h3>
              <p className="card-description text-xs">Tamper-evident log integrity</p>
            </div>
            <div className="card-content space-y-4">
              <div className="flex items-center gap-3">
                <div
                  className={`p-3 rounded-full ${chainValid == null ? 'bg-muted' : chainValid ? 'bg-success/10' : 'bg-destructive/10'}`}
                >
                  {chainValid == null ? (
                    <Shield className="w-6 h-6 text-muted-foreground" />
                  ) : chainValid ? (
                    <CheckCircle className="w-6 h-6 text-success" />
                  ) : (
                    <XCircle className="w-6 h-6 text-destructive" />
                  )}
                </div>
                <div>
                  <p
                    className={`text-sm font-semibold ${chainValid == null ? 'text-muted-foreground' : chainValid ? 'text-success' : 'text-destructive'}`}
                  >
                    {chainValid == null
                      ? 'Chain Integrity Unknown'
                      : chainValid
                        ? 'Chain Integrity Verified'
                        : 'Chain Integrity Compromised'}
                  </p>
                  {security?.lastAuditVerification && (
                    <p className="text-xs text-muted-foreground">
                      Last verified: {new Date(security.lastAuditVerification).toLocaleString()}
                    </p>
                  )}
                </div>
              </div>
              <div className="border-t pt-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">Total Entries</span>
                  <span className="text-sm font-bold">{figure(security?.auditEntriesTotal)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">Blocked Requests</span>
                  <span
                    className={`text-sm font-bold ${above(security?.blockedRequestsTotal, 0) ? 'text-warning' : ''}`}
                  >
                    {figure(security?.blockedRequestsTotal)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">Injection Attempts</span>
                  <span
                    className={`text-sm font-bold ${above(injections, 0) ? 'text-destructive' : ''}`}
                  >
                    {figure(injections)}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
