import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileText, Loader2, CheckCircle, AlertCircle } from 'lucide-react';
import { fetchPersonalities, ingestText } from '../../api/client';
import { useKbScope } from './KnowledgeBaseContext';

export function ConnectorsPanel() {
  const queryClient = useQueryClient();
  const kbScope = useKbScope();
  const isOrg = kbScope === 'organization';

  const { data: personalitiesData } = useQuery({
    queryKey: ['personalities'],
    queryFn: fetchPersonalities,
    staleTime: 30000,
    enabled: !isOrg,
  });
  const personalities = personalitiesData?.personalities ?? [];

  // Paste Text
  const [pasteText, setPasteText] = useState('');
  const [pasteTitle, setPasteTitle] = useState('');
  const [pastePersonality, setPastePersonality] = useState('');
  const [pasteLoading, setPasteLoading] = useState(false);
  const [pasteResult, setPasteResult] = useState<{ ok: boolean; msg: string } | null>(null);

  async function handlePaste() {
    if (!pasteText.trim() || !pasteTitle.trim()) return;
    setPasteLoading(true);
    setPasteResult(null);
    try {
      const res = await ingestText(pasteText.trim(), pasteTitle.trim(), {
        personalityId: isOrg ? undefined : pastePersonality || undefined,
        visibility: isOrg ? 'shared' : undefined,
      });
      void queryClient.invalidateQueries({ queryKey: ['kb-documents'] });
      const { title, status, errorMessage } = res.document;
      if (status === 'error') throw new Error(errorMessage ?? `${title} could not be stored`);
      setPasteResult({ ok: true, msg: `Added: ${title}` });
      setPasteText('');
      setPasteTitle('');
    } catch (err) {
      setPasteResult({ ok: false, msg: err instanceof Error ? err.message : String(err) });
    } finally {
      setPasteLoading(false);
    }
  }

  const personalitySelector = (value: string, onChange: (v: string) => void) => (
    <select
      value={value}
      onChange={(e) => {
        onChange(e.target.value);
      }}
      className="bg-card border border-border rounded-sm text-xs py-1.5 px-2 w-full"
    >
      <option value="">Global (All Personalities)</option>
      {personalities.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  );

  const resultBanner = (result: { ok: boolean; msg: string } | null) =>
    result ? (
      <p
        role={result.ok ? 'status' : 'alert'}
        className={`text-xs flex items-center gap-1 ${result.ok ? 'text-green-600' : 'text-red-600'}`}
      >
        {result.ok ? (
          <CheckCircle className="w-3 h-3 shrink-0" />
        ) : (
          <AlertCircle className="w-3 h-3 shrink-0" />
        )}
        {result.msg}
      </p>
    ) : null;

  return (
    <div className="space-y-4">
      {/* Paste Text */}
      <div className="card">
        <div className="card-header p-3 sm:p-4!">
          <h3 className="card-title text-sm flex items-center gap-2">
            <FileText className="w-4 h-4 text-muted-foreground" />
            Paste Text
          </h3>
          <p className="text-xs text-muted-foreground mt-1">
            Directly paste content to add to the knowledge base.
          </p>
        </div>
        <div className="card-content space-y-2 p-3 sm:p-4! pt-0 sm:pt-0!">
          <input
            type="text"
            value={pasteTitle}
            onChange={(e) => {
              setPasteTitle(e.target.value);
            }}
            placeholder="Title *"
            className="w-full bg-card border border-border rounded-sm text-sm py-1.5 px-2"
          />
          <textarea
            value={pasteText}
            onChange={(e) => {
              setPasteText(e.target.value);
            }}
            placeholder="Paste or type content here…"
            rows={6}
            className="w-full bg-card border border-border rounded-sm text-sm py-1.5 px-2 font-mono resize-y"
          />
          {!isOrg && <div>{personalitySelector(pastePersonality, setPastePersonality)}</div>}
          <button
            className="btn btn-primary text-xs h-8 px-3 disabled:opacity-50"
            onClick={() => void handlePaste()}
            disabled={pasteLoading || !pasteText.trim() || !pasteTitle.trim()}
          >
            {pasteLoading ? <Loader2 className="w-3 h-3 animate-spin mr-1" /> : null}
            Add to Knowledge Base
          </button>
          {resultBanner(pasteResult)}
        </div>
      </div>

      <p className="text-xs text-muted-foreground">
        Adding web pages, GitHub wikis and Mneme notes is not available on this server.
      </p>
    </div>
  );
}
