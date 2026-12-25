/**
 * AgnosticPanel — the Agnostic Agent Platform on the Connections page.
 *
 * The server has no routes for the platform's presets and crews: it can only tell whether the
 * platform answers. The agents reach it through the tools of the MCP service.
 */

import { useQuery } from '@tanstack/react-query';
import { Cpu, RefreshCw } from 'lucide-react';
import { probeEcosystemService } from '../../api/client';
import { ErrorNote } from '../common/ErrorNote';

export default function AgnosticPanel() {
  const {
    data: service,
    error,
    isFetching,
    refetch,
  } = useQuery({
    queryKey: ['ecosystem-probe', 'agnostic'],
    queryFn: () => probeEcosystemService('agnostic'),
    refetchOnWindowFocus: false,
  });

  return (
    <div className="card p-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold flex items-center gap-2">
          <Cpu className="w-5 h-5 text-primary" />
          Agnostic Agent Platform
        </h3>
        <button
          onClick={() => void refetch()}
          disabled={isFetching}
          className="btn btn-ghost btn-sm flex items-center gap-1.5"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isFetching ? 'animate-spin' : ''}`} />
          Check again
        </button>
      </div>

      {error ? (
        <ErrorNote error={error} prefix="Could not check whether the platform answers" />
      ) : service?.error ? (
        <p role="alert" className="text-sm text-destructive wrap-break-word">
          The platform does not answer at {service.url}: {service.error}
        </p>
      ) : service ? (
        <p className="text-sm text-success wrap-break-word">
          The platform answers at {service.url} ({service.lastProbeLatencyMs} ms).
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">Checking whether the platform answers…</p>
      )}

      <p className="text-xs text-muted-foreground">
        Its presets and crews can be neither shown nor started here, because this server has no
        routes for them. Agents use the platform through the agnostic_* tools of the MCP service;
        the switch “Agnostic QA” on the MCP tab offers them.
      </p>
    </div>
  );
}
