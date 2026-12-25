import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw, Loader2, BarChart3 } from 'lucide-react';
import { fetchPersonalities, listDocuments } from '../../api/client';
import type { KbDocument } from '../../types';
import { useKbScope } from './KnowledgeBaseContext';

const ALL_PERSONALITIES = '__all__';

function KpiCard({ label, value }: { label: string; value: number }) {
  return (
    <div className="card p-3 sm:p-4">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-xl font-bold mt-0.5">{value}</p>
    </div>
  );
}

/** The state of the documents, which is all that the server knows about the knowledge base. */
export function KnowledgeHealthPanel() {
  const kbScope = useKbScope();
  const isOrg = kbScope === 'organization';
  const [selectedPersonalityId, setSelectedPersonalityId] = useState(ALL_PERSONALITIES);

  const { data: personalitiesData } = useQuery({
    queryKey: ['personalities'],
    queryFn: fetchPersonalities,
    staleTime: 30000,
    enabled: !isOrg,
  });
  const personalities = personalitiesData?.personalities ?? [];

  const filterPersonalityId =
    isOrg || selectedPersonalityId === ALL_PERSONALITIES ? undefined : selectedPersonalityId;

  const { data, error, refetch, isFetching } = useQuery({
    // The list of DocumentsPanel, which invalidates it
    queryKey: ['kb-documents', kbScope, filterPersonalityId],
    queryFn: () =>
      listDocuments({
        personalityId: filterPersonalityId,
        visibility: isOrg ? 'shared' : undefined,
      }),
    staleTime: 5000,
  });

  const documents = data?.documents ?? [];
  const withStatus = (...statuses: KbDocument['status'][]) =>
    documents.filter((d) => statuses.includes(d.status)).length;
  const byFormat = new Map<string, number>();
  for (const { format } of documents) byFormat.set(format, (byFormat.get(format) ?? 0) + 1);

  return (
    <div className="space-y-4">
      {/* Header controls */}
      <div className="flex items-center gap-3 flex-wrap">
        {!isOrg && (
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            Personality:
            <select
              value={selectedPersonalityId}
              onChange={(e) => {
                setSelectedPersonalityId(e.target.value);
              }}
              className="bg-card border border-border rounded-sm text-xs py-1 px-2 text-foreground"
            >
              <option value={ALL_PERSONALITIES}>All</option>
              {personalities.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <button
          className="btn btn-ghost text-xs h-7 px-2 flex items-center gap-1 disabled:opacity-50"
          onClick={() => void refetch()}
          disabled={isFetching}
        >
          <RefreshCw className={`w-3 h-3 ${isFetching ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {error && (
        <p role="alert" className="py-8 text-center text-sm text-destructive">
          The documents could not be loaded: {error.message}
        </p>
      )}
      {!data && !error && (
        <div className="flex justify-center py-8">
          <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
        </div>
      )}
      {data && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-4">
            <KpiCard label="Documents" value={data.total} />
            <KpiCard label="Chunks" value={documents.reduce((sum, d) => sum + d.chunkCount, 0)} />
            <KpiCard label="In Progress" value={withStatus('pending', 'processing')} />
            <KpiCard label="Failed" value={withStatus('error')} />
          </div>

          <p className="text-xs text-muted-foreground">
            {data.total > documents.length &&
              `Except for their number, these are the figures of the newest documents only (${documents.length}). `}
            The server does not record the searches in the knowledge base, so how well it answers is
            not known.
          </p>

          {documents.length > 0 && (
            <div className="card">
              <div className="card-header p-3 sm:p-4!">
                <h3 className="card-title text-sm flex items-center gap-2">
                  <BarChart3 className="w-4 h-4 text-muted-foreground" />
                  Documents by Format
                </h3>
              </div>
              <div className="card-content p-3 sm:p-4! pt-0 sm:pt-0! space-y-2">
                {[...byFormat].map(([format, count]) => (
                  <div key={format} className="flex items-center gap-2">
                    <span className="text-xs font-mono w-16 shrink-0 text-muted-foreground">
                      {format}
                    </span>
                    <div className="flex-1 bg-muted rounded-full h-1.5 overflow-hidden">
                      <div
                        className="h-full bg-primary rounded-full"
                        style={{ width: `${(count / documents.length) * 100}%` }}
                      />
                    </div>
                    <span className="text-xs text-muted-foreground w-6 text-right">{count}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
