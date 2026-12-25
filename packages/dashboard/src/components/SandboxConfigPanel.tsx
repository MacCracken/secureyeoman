/**
 * SandboxConfigPanel — the sandbox of this server, for Admin > Security.
 *
 * Shows the sandbox technologies the host offers, which one is active, and the host's health.
 * The technology can only be switched where the server runs a sandbox at all.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Shield,
  ShieldCheck,
  ShieldAlert,
  ShieldOff,
  RefreshCw,
  CheckCircle,
  XCircle,
  AlertTriangle,
  HelpCircle,
} from 'lucide-react';
import * as api from '../api/client';
import { ErrorNote } from './common/ErrorNote';

function StrengthBar({ strength }: { strength: number }) {
  const color = strength >= 70 ? 'bg-green-500' : strength >= 40 ? 'bg-yellow-500' : 'bg-red-500';
  return (
    <div className="flex items-center gap-2">
      <div className="w-16 h-1.5 bg-muted rounded-full overflow-hidden">
        <div className={`h-full ${color} rounded-full`} style={{ width: `${strength}%` }} />
      </div>
      <span className="text-[10px] text-muted-foreground">{strength}</span>
    </div>
  );
}

function HealthBadge({ healthy, durationMs }: { healthy?: boolean; durationMs?: number }) {
  const [Icon, label, color] =
    healthy === true
      ? [CheckCircle, 'Healthy', 'text-green-500']
      : healthy === false
        ? [XCircle, 'Degraded', 'text-red-500']
        : [HelpCircle, 'Unknown', 'text-muted-foreground'];
  return (
    <span className={`flex items-center gap-1 text-[10px] ${color}`}>
      <Icon className="w-3 h-3" />
      {label}
      {durationMs !== undefined && <span className="text-muted-foreground">({durationMs}ms)</span>}
    </span>
  );
}

export default function SandboxConfigPanel() {
  const queryClient = useQueryClient();

  const { data: capabilities, error: capabilitiesError } = useQuery({
    queryKey: ['sandbox-capabilities'],
    queryFn: () => api.fetchSandboxCapabilities(),
    refetchInterval: 60_000,
  });

  const { data: status, error: statusError } = useQuery({
    queryKey: ['sandbox-status'],
    queryFn: () => api.fetchSandboxStatus(),
  });

  const {
    data: health,
    error: healthError,
    refetch: refetchHealth,
  } = useQuery({
    queryKey: ['sandbox-health'],
    queryFn: () => api.fetchSandboxHealth(),
    refetchInterval: 120_000,
  });

  const switchMutation = useMutation({
    mutationFn: (technology: string) => api.switchSandboxTechnology(technology),
    onSuccess: () => {
      for (const key of ['sandbox-status', 'sandbox-capabilities', 'sandbox-health']) {
        void queryClient.invalidateQueries({ queryKey: [key] });
      }
    },
  });

  return (
    <div className="space-y-4">
      {/* Header with health status */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Shield className="w-4 h-4 text-primary" />
          <h3 className="text-sm font-semibold">Sandbox Isolation</h3>
        </div>
        <div className="flex items-center gap-2">
          {/* The last answer says nothing once the check itself fails */}
          {healthError ? (
            <HealthBadge />
          ) : (
            health && <HealthBadge healthy={health.healthy} durationMs={health.checkDurationMs} />
          )}
          <button
            onClick={() => {
              void refetchHealth();
            }}
            className="p-1 rounded-sm hover:bg-muted transition-colors"
            title="Run health check"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <ErrorNote prefix="The health check failed" error={healthError} />
      {!status && <ErrorNote prefix="The sandbox status could not be loaded" error={statusError} />}
      <ErrorNote prefix="The technology was not switched" error={switchMutation.error} />

      {status && !status.enabled && (
        <div className="flex items-start gap-2 p-3 rounded-lg border border-warning/40 bg-warning/10 text-xs">
          <ShieldOff className="w-4 h-4 text-warning shrink-0" />
          <span>
            No sandbox is active: this server does not run code in one. The list shows what the host
            offers.
          </span>
        </div>
      )}

      {/* Active technology */}
      {status?.enabled && (
        <div className="p-3 rounded-lg border border-primary/30 bg-primary/5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-primary" />
              <div>
                <div className="text-xs font-medium">{status.sandboxType}</div>
                <div className="text-[10px] text-muted-foreground">
                  Active &middot; {status.technology === 'auto' ? 'auto-selected' : 'explicit'}
                </div>
              </div>
            </div>
            <StrengthBar strength={status.strength} />
          </div>
        </div>
      )}

      {/* Technology list */}
      <div className="space-y-1">
        <h4 className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
          Available Technologies
        </h4>
        {!capabilities && (
          <ErrorNote prefix="The technologies could not be loaded" error={capabilitiesError} />
        )}
        {(capabilities?.technologies ?? []).map((tech) => (
          <div
            key={tech.technology}
            className={`flex items-center justify-between p-2 rounded-lg border ${
              tech.technology === capabilities?.activeTechnology
                ? 'border-primary/30 bg-primary/5'
                : tech.available
                  ? 'border-border bg-card'
                  : 'border-border bg-card opacity-50'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              {tech.available ? (
                <CheckCircle className="w-3.5 h-3.5 text-green-500 shrink-0" />
              ) : (
                <AlertTriangle className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
              )}
              <div className="min-w-0">
                <div className="text-xs font-medium capitalize">{tech.technology}</div>
                {!tech.available && tech.missingPrerequisites.length > 0 && (
                  <div className="text-[10px] text-muted-foreground truncate">
                    Missing: {tech.missingPrerequisites.join(', ')}
                  </div>
                )}
              </div>
            </div>
            <div className="flex items-center gap-2">
              {status?.enabled &&
                tech.available &&
                tech.technology !== capabilities?.activeTechnology && (
                  <button
                    className="btn btn-ghost btn-xs"
                    disabled={switchMutation.isPending}
                    onClick={() => {
                      switchMutation.mutate(tech.technology);
                    }}
                  >
                    Use
                  </button>
                )}
              <StrengthBar strength={tech.strength} />
            </div>
          </div>
        ))}
      </div>

      {/* Health error details */}
      {health && !health.healthy && health.error && (
        <div className="p-2 rounded-lg border border-red-500/30 bg-red-500/5">
          <div className="flex items-center gap-1.5 text-xs text-red-500">
            <ShieldAlert className="w-3.5 h-3.5" />
            <span className="font-medium">Health Check Failed</span>
          </div>
          <p className="text-[10px] text-muted-foreground mt-1">{health.error}</p>
        </div>
      )}
    </div>
  );
}
