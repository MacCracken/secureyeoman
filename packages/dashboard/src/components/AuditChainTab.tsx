import { Shield, Clock, AlertTriangle } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { fetchAuditStats } from '../api/client';

export function AuditChainTab() {
  const {
    data: auditStats,
    isLoading: auditLoading,
    error: auditError,
  } = useQuery({
    queryKey: ['audit-stats'],
    queryFn: fetchAuditStats,
  });

  return (
    <div className="card">
      <div className="p-4 border-b flex items-center gap-2">
        <Shield className="w-5 h-5 text-primary" />
        <h3 className="font-medium">Audit Chain</h3>
      </div>
      <div className="p-4 space-y-4">
        {auditLoading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Clock className="w-4 h-4 animate-spin" /> Loading audit stats...
          </div>
        ) : auditError || !auditStats ? (
          <p role="alert" className="text-sm text-destructive">
            The status of the audit chain is unknown, because it could not be read:{' '}
            {auditError?.message}
          </p>
        ) : (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <p className="text-sm text-muted-foreground">Chain Status</p>
                <div className="flex items-center gap-2 mt-1">
                  {auditStats.chainValid == null ? (
                    <>
                      <span className="w-2 h-2 rounded-full bg-muted-foreground" />
                      <span className="font-medium text-muted-foreground">
                        Unknown (not verified yet)
                      </span>
                    </>
                  ) : auditStats.chainValid ? (
                    <>
                      <span className="w-2 h-2 rounded-full bg-success" />
                      <span className="font-medium text-success">Valid</span>
                    </>
                  ) : (
                    <>
                      <span className="w-2 h-2 rounded-full bg-destructive" />
                      <span className="font-medium text-destructive">Invalid</span>
                    </>
                  )}
                </div>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Total Entries</p>
                <p className="text-xl font-bold">{auditStats.totalEntries}</p>
              </div>
              {auditStats.lastVerification && (
                <div>
                  <p className="text-sm text-muted-foreground">Last Verification</p>
                  <p className="text-sm">
                    {new Date(auditStats.lastVerification).toLocaleString()}
                  </p>
                </div>
              )}
              {auditStats.dbSizeEstimateMb != null && (
                <div>
                  <p className="text-sm text-muted-foreground">Database Size</p>
                  <p className="text-sm">{auditStats.dbSizeEstimateMb.toFixed(1)} MB</p>
                </div>
              )}
            </div>

            {/* Invalid-chain detail */}
            {auditStats.chainValid === false && (
              <div className="border border-destructive/30 bg-destructive/5 rounded-md p-3 space-y-2">
                <div className="flex items-center gap-2 text-destructive text-sm font-medium">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  Chain integrity failure detected
                </div>
                {auditStats.chainError && (
                  <p className="text-xs text-muted-foreground">{auditStats.chainError}</p>
                )}
                {auditStats.chainBrokenAt && (
                  <p className="text-xs text-muted-foreground font-mono truncate">
                    First broken entry: {auditStats.chainBrokenAt}
                  </p>
                )}
                <p className="text-xs text-muted-foreground">
                  The chain cannot be repaired: signing its entries again would hide the tampering
                  that it is there to show.
                </p>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
