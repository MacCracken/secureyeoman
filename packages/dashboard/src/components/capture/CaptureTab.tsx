/**
 * Capture Management Tab (Phase 108-F)
 *
 * Sub-sections:
 *  - Active Captures: pulsing indicator + stop button
 *  - Pending Consents: approve/deny buttons with auto-refresh
 *  - Capture Settings: duration limits, allowed targets
 */

import { useState, useEffect, useCallback, lazy, Suspense } from 'react';
import {
  fetchPendingConsents,
  grantConsent,
  denyConsent,
  revokeConsent,
  fetchActiveRecordings,
  stopRecording,
} from '../../api/client';
import type { CaptureConsentItem, CaptureRecordingItem } from '../../api/client';
import { ErrorNote } from '../common/ErrorNote';

const ConsentDialog = lazy(() => import('./ConsentDialog'));

export default function CaptureTab() {
  // Undefined while not known, which is not the same as none
  const [consents, setConsents] = useState<CaptureConsentItem[]>();
  const [recordings, setRecordings] = useState<CaptureRecordingItem[]>();
  const [consentsError, setConsentsError] = useState<Error | null>(null);
  const [recordingsError, setRecordingsError] = useState<Error | null>(null);
  const [selectedConsent, setSelectedConsent] = useState<CaptureConsentItem | null>(null);
  const [loading, setLoading] = useState(true);
  /** Why the last action failed. It stays until the next one: the lists reload every 5 s. */
  const [actionError, setActionError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const [consentRes, recordingRes] = await Promise.allSettled([
      fetchPendingConsents(),
      fetchActiveRecordings(),
    ]);
    if (consentRes.status === 'fulfilled') setConsents(consentRes.value.consents);
    setConsentsError(consentRes.status === 'rejected' ? (consentRes.reason as Error) : null);
    if (recordingRes.status === 'fulfilled') setRecordings(recordingRes.value.recordings);
    setRecordingsError(recordingRes.status === 'rejected' ? (recordingRes.reason as Error) : null);
    setLoading(false);
  }, []);

  useEffect(() => {
    void refresh();
    const interval = setInterval(() => void refresh(), 5000);
    return () => {
      clearInterval(interval);
    };
  }, [refresh]);

  const act = async (failure: string, action: () => Promise<unknown>) => {
    setActionError(null);
    try {
      await action();
      setSelectedConsent(null);
    } catch (err) {
      setActionError(`${failure}: ${(err as Error).message}`);
    }
    // After a refusal too: the request may have expired or been answered elsewhere
    await refresh();
  };

  const handleGrant = (id: string) => act('The consent was not granted', () => grantConsent(id));

  const handleDeny = (id: string) => act('The consent was not denied', () => denyConsent(id));

  const _handleRevoke = (id: string) => act('The consent was not revoked', () => revokeConsent(id));

  const handleStopRecording = (sessionId: string) =>
    act('The recording was not stopped', () => stopRecording(sessionId));

  if (loading) {
    return <div className="p-4 text-zinc-500">Loading capture data...</div>;
  }

  return (
    <div className="space-y-6 p-4">
      <ErrorNote error={actionError} />

      {/* Active Captures */}
      <section>
        <h3 className="text-lg font-semibold mb-3">Active Captures</h3>
        <ErrorNote
          prefix="Could not load the recordings"
          error={recordingsError}
          className="mb-2"
        />
        {recordings?.length === 0 && !recordingsError ? (
          <p className="text-zinc-500 text-sm">No active recordings</p>
        ) : (
          <div className="space-y-2">
            {recordings?.map((r) => (
              <div
                key={r.id}
                className="flex items-center justify-between p-3 bg-zinc-50 dark:bg-zinc-700 rounded-sm"
              >
                <div className="flex items-center gap-2">
                  <span className="w-2 h-2 bg-red-500 rounded-full animate-pulse" />
                  <span className="font-mono text-sm">{r.id.slice(0, 8)}</span>
                  <span className="text-zinc-500 text-sm">
                    Started {new Date(r.startedAt).toLocaleTimeString()}
                  </span>
                </div>
                <button
                  onClick={() => void handleStopRecording(r.id)}
                  className="px-3 py-1 bg-red-600 text-white text-sm rounded-sm hover:bg-red-700"
                >
                  Stop
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Pending Consents */}
      <section>
        <h3 className="text-lg font-semibold mb-3">Pending Consents</h3>
        <ErrorNote
          prefix="Could not load the consent requests"
          error={consentsError}
          className="mb-2"
        />
        {consents?.length === 0 && !consentsError ? (
          <p className="text-zinc-500 text-sm">No pending consent requests</p>
        ) : (
          <div className="space-y-2">
            {consents?.map((c) => (
              <div
                key={c.id}
                className="flex items-center justify-between p-3 bg-yellow-50 dark:bg-yellow-900/20 rounded-sm"
              >
                <div>
                  <p className="font-medium">{c.scope.resource}</p>
                  <p className="text-sm text-zinc-500">{c.scope.purpose}</p>
                  <p className="text-xs text-zinc-400">
                    Expires in {Math.max(0, Math.ceil((c.expiresAt - Date.now()) / 1000))}s
                  </p>
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={() => void handleDeny(c.id)}
                    className="px-3 py-1 bg-red-600 text-white text-sm rounded-sm hover:bg-red-700"
                  >
                    Deny
                  </button>
                  <button
                    onClick={() => void handleGrant(c.id)}
                    className="px-3 py-1 bg-green-600 text-white text-sm rounded-sm hover:bg-green-700"
                  >
                    Approve
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Consent Dialog */}
      {selectedConsent && (
        <Suspense fallback={null}>
          <ConsentDialog
            consent={selectedConsent}
            onGrant={(id) => void handleGrant(id)}
            onDeny={(id) => void handleDeny(id)}
            onClose={() => {
              setSelectedConsent(null);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
