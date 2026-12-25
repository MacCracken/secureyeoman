import { Clock } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { fetchMetrics } from '../api/client';
import { above, figure } from '../utils/figure';
import { ErrorNote } from './common/ErrorNote';

export function RateLimitingTab() {
  const { data: metrics, error } = useQuery({
    queryKey: ['metrics'],
    queryFn: fetchMetrics,
    refetchInterval: 10000,
  });
  const security = metrics?.security;

  return (
    <div className="card">
      <div className="p-4 border-b flex items-center gap-2">
        <Clock className="w-5 h-5 text-primary" />
        <h3 className="font-medium">Rate Limiting</h3>
      </div>
      <div className="p-4">
        <ErrorNote prefix="Could not load the metrics" error={error} className="mb-3" />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <p className="text-sm text-muted-foreground">Rate Limit Hits</p>
            <p className="text-xl font-bold">{figure(security?.rateLimitHitsTotal)}</p>
          </div>
          <div>
            <p className="text-sm text-muted-foreground">Blocked Requests</p>
            <p className="text-xl font-bold">{figure(security?.blockedRequestsTotal)}</p>
          </div>
          <div>
            <p className="text-sm text-muted-foreground">Injection Attempts</p>
            <p
              className={`text-xl font-bold ${above(security?.injectionAttemptsTotal, 0) ? 'text-destructive' : ''}`}
            >
              {figure(security?.injectionAttemptsTotal)}
            </p>
          </div>
          <div>
            <p className="text-sm text-muted-foreground">Permission Denials</p>
            <p className="text-xl font-bold">{figure(security?.permissionDenialsTotal)}</p>
          </div>
        </div>
      </div>
    </div>
  );
}
