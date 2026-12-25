import { useState, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Check, Loader2, X, Cpu, Download, Trash2 } from 'lucide-react';
import {
  fetchModelInfo,
  switchModel,
  fetchOllamaPull,
  deleteOllamaModel,
  fetchModelHealth,
} from '../api/client';
import type { ModelInfoResponse, Personality } from '../types';

function formatDiskSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(0)} MB`;
  return `${(bytes / 1e3).toFixed(0)} KB`;
}

/** For so long the server answers with the list it has, whatever was downloaded since. */
const MODEL_LIST_AGE_MS = 10_000;

interface ModelWidgetProps {
  /** The personality in use, when it has a model of its own. */
  ownModelOf?: Pick<Personality, 'name' | 'defaultModel'>;
  onClose: () => void;
  onModelSwitch?: () => void;
}

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  gemini: 'Gemini',
  ollama: 'Ollama (Local)',
  opencode: 'OpenCode (Zen)',
};

function formatPrice(inputPer1M: number | null, outputPer1M: number | null): string {
  if (inputPer1M === null || outputPer1M === null) return 'Price not known';
  if (inputPer1M === 0 && outputPer1M === 0) return 'Free';
  return `$${inputPer1M} / $${outputPer1M} per 1M tokens`;
}

export function ModelWidget({ ownModelOf, onClose, onModelSwitch }: ModelWidgetProps) {
  const queryClient = useQueryClient();

  const { data, error, isLoading } = useQuery({
    queryKey: ['model-info'],
    queryFn: fetchModelInfo,
  });

  const { data: health } = useQuery({
    queryKey: ['model-health'],
    queryFn: fetchModelHealth,
    refetchInterval: 30_000,
  });

  const [expandedProviders, setExpandedProviders] = useState(new Set());

  // Expand current provider once on initial data load
  const resolvedProvider = data?.current.provider;
  useEffect(() => {
    if (resolvedProvider) {
      setExpandedProviders((prev) => {
        if (prev.size > 0) return prev; // already interacted — don't override
        return new Set([resolvedProvider]);
      });
    }
  }, [resolvedProvider]);

  const switchMutation = useMutation({
    mutationFn: switchModel,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['model-info'] });
      onModelSwitch?.();
    },
  });

  const [pullModel, setPullModel] = useState('');
  const [pullStatus, setPullStatus] = useState<string | null>(null);
  const [pullProgress, setPullProgress] = useState<number | null>(null);
  const [pullError, setPullError] = useState<string | null>(null);
  const [isPulling, setIsPulling] = useState(false);

  const deleteMutation = useMutation({
    mutationFn: deleteOllamaModel,
    onSuccess: (_result, deleted) => {
      // Not refetched: for some seconds the server still answers with the list from before.
      queryClient.setQueryData<ModelInfoResponse>(['model-info'], (old) => {
        if (!old) return old;
        const { ollama = [], ...others } = old.available;
        const left = ollama.filter((m) => m.model !== deleted);
        return { ...old, available: left.length > 0 ? { ...others, ollama: left } : others };
      });
    },
  });

  const refetchModels = () => void queryClient.invalidateQueries({ queryKey: ['model-info'] });

  const handlePull = async () => {
    if (!pullModel.trim() || isPulling) return;
    setIsPulling(true);
    setPullStatus(null);
    setPullProgress(null);
    setPullError(null);
    try {
      for await (const progress of fetchOllamaPull(pullModel.trim())) {
        if (progress.error) throw new Error(progress.error);
        if (progress.status === 'success') {
          setPullStatus('success');
          setPullProgress(100);
          refetchModels();
          setTimeout(refetchModels, MODEL_LIST_AGE_MS);
          setPullModel('');
          return;
        }
        if (progress.total && progress.completed !== undefined) {
          setPullProgress(Math.round((progress.completed / progress.total) * 100));
        }
        if (progress.status) {
          setPullStatus(progress.status);
        }
      }
      throw new Error('The download ended before it was complete');
    } catch (err) {
      setPullError(err instanceof Error ? err.message : 'Pull failed');
    } finally {
      setIsPulling(false);
    }
  };

  const toggleProvider = (provider: string) => {
    setExpandedProviders((prev) => {
      const next = new Set(prev);
      if (next.has(provider)) {
        next.delete(provider);
      } else {
        next.add(provider);
      }
      return next;
    });
  };

  const handleSwitch = (provider: string, model: string) => {
    if (data?.current.provider === provider && data?.current.model === model) return;
    switchMutation.mutate({ provider, model });
  };

  if (isLoading) {
    return (
      <div className="card p-4 w-80 shadow-lg">
        <div className="flex items-center justify-center py-8">
          <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="card p-4 w-80 shadow-lg flex items-start justify-between gap-2">
        <p role="alert" className="text-xs text-destructive">
          The models could not be loaded{error ? `: ${error.message}` : ''}
        </p>
        <button onClick={onClose} className="btn-ghost p-1 rounded-sm" aria-label="Close">
          <X className="w-4 h-4" />
        </button>
      </div>
    );
  }

  const currentProvider = data.current.provider;
  const currentModel = data.current.model;
  // An Ollama without models is not listed, but the first one has to be pulled somewhere.
  const available =
    health?.ollama === 'ok' && !data.available.ollama
      ? { ...data.available, ollama: [] }
      : data.available;

  return (
    <div className="card w-80 shadow-lg max-h-[500px] overflow-hidden flex flex-col">
      {/* Header */}
      <div className="flex items-center justify-between p-3 border-b">
        <div className="flex items-center gap-2">
          <Cpu className="w-4 h-4 text-primary" />
          <span className="text-sm font-medium">Model Selection</span>
        </div>
        <button onClick={onClose} className="btn-ghost p-1 rounded-sm">
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Current model */}
      <div className="px-3 py-2 bg-primary/5 border-b">
        <p className="text-xs text-muted-foreground">Current Model</p>
        <p className="text-sm font-medium">
          {currentModel}
          <span className="text-xs text-muted-foreground ml-2">
            {PROVIDER_LABELS[currentProvider] ?? currentProvider}
          </span>
        </p>
        <p className="text-xs text-muted-foreground">
          max tokens: {data.current.maxTokens}
          {data.current.temperature !== null && ` | temp: ${data.current.temperature}`}
        </p>
        {ownModelOf?.defaultModel && (
          <p className="text-xs text-warning mt-1">
            {ownModelOf.name} has a model of its own and answers with{' '}
            {ownModelOf.defaultModel.provider}/{ownModelOf.defaultModel.model}, whatever is chosen
            here. It is set in the personality.
          </p>
        )}
      </div>

      {/* Model list */}
      <div className="overflow-y-auto flex-1">
        {Object.entries(available).map(([provider, models]) => (
          <div key={provider}>
            <button
              onClick={() => {
                toggleProvider(provider);
              }}
              className="w-full flex items-center gap-2 px-3 py-2 text-sm font-medium hover:bg-muted/50 border-b"
            >
              {expandedProviders.has(provider) ? (
                <ChevronDown className="w-3 h-3" />
              ) : (
                <ChevronRight className="w-3 h-3" />
              )}
              {PROVIDER_LABELS[provider] ?? provider}
              {provider === 'ollama' && health && (
                <span
                  title={health.ollama === 'ok' ? 'Ollama is running' : 'Ollama does not answer'}
                  className={`inline-block w-2 h-2 rounded-full ${
                    health.ollama === 'ok' ? 'bg-green-500' : 'bg-red-500'
                  }`}
                />
              )}
              <span className="text-xs text-muted-foreground ml-auto">{models.length} models</span>
            </button>

            {expandedProviders.has(provider) && (
              <div className="divide-y">
                {models.map((m) => {
                  const isActive = m.provider === currentProvider && m.model === currentModel;
                  const isSwitching =
                    switchMutation.isPending &&
                    switchMutation.variables?.provider === m.provider &&
                    switchMutation.variables?.model === m.model;
                  const isDeleting =
                    deleteMutation.isPending && deleteMutation.variables === m.model;
                  const isOllama = provider === 'ollama';

                  return (
                    <div
                      key={m.model}
                      className={`flex items-center ${isActive ? 'bg-primary/15 border-l-2 border-primary' : ''}`}
                    >
                      <button
                        onClick={() => {
                          handleSwitch(m.provider, m.model);
                        }}
                        disabled={isActive || switchMutation.isPending}
                        className="flex-1 text-left px-4 py-2 text-sm hover:bg-muted/50 disabled:opacity-60"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-mono text-xs">{m.model}</span>
                          <div className="flex items-center gap-1">
                            {isOllama && m.size && (
                              <span className="text-xs text-muted-foreground">
                                {formatDiskSize(m.size)}
                              </span>
                            )}
                            {isActive && <Check className="w-3 h-3 text-primary" />}
                            {isSwitching && <Loader2 className="w-3 h-3 animate-spin" />}
                          </div>
                        </div>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          {formatPrice(m.inputPer1M, m.outputPer1M)}
                        </p>
                      </button>
                      {isOllama && (
                        <button
                          onClick={() => {
                            deleteMutation.mutate(m.model);
                          }}
                          disabled={deleteMutation.isPending}
                          className="p-2 hover:bg-destructive/10 hover:text-destructive rounded-sm mr-1"
                          title={`Remove ${m.model}`}
                        >
                          {isDeleting ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Trash2 className="w-3 h-3" />
                          )}
                        </button>
                      )}
                    </div>
                  );
                })}

                {/* Ollama pull form */}
                {provider === 'ollama' && (
                  <div className="px-3 py-2 border-t">
                    <p className="text-xs text-muted-foreground mb-1">Pull new model</p>
                    <div className="flex gap-1">
                      <input
                        type="text"
                        value={pullModel}
                        onChange={(e) => {
                          setPullModel(e.target.value);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handlePull();
                        }}
                        placeholder="e.g. llama3:8b"
                        className="flex-1 px-2 py-1 text-xs border rounded-sm bg-background focus:outline-hidden focus:ring-1 focus:ring-primary"
                        disabled={isPulling}
                      />
                      <button
                        onClick={() => void handlePull()}
                        disabled={isPulling || !pullModel.trim()}
                        className="btn-ghost p-1 rounded-sm"
                        title="Pull model"
                      >
                        {isPulling ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Download className="w-3 h-3" />
                        )}
                      </button>
                    </div>
                    {isPulling && pullStatus && (
                      <div className="mt-1">
                        <div className="flex items-center justify-between text-xs text-muted-foreground">
                          <span>{pullStatus}</span>
                          {pullProgress !== null && <span>{pullProgress}%</span>}
                        </div>
                        {pullProgress !== null && (
                          <div className="h-1 bg-muted rounded-sm mt-0.5">
                            <div
                              className="h-1 bg-primary rounded-sm transition-all"
                              style={{ width: `${pullProgress}%` }}
                            />
                          </div>
                        )}
                      </div>
                    )}
                    {pullStatus === 'success' && (
                      <p className="text-xs text-green-600 mt-1">✓ Pulled successfully</p>
                    )}
                    {pullError && (
                      <p role="alert" className="text-xs text-destructive mt-1">
                        {pullError}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Error feedback */}
      {switchMutation.isError && (
        <div role="alert" className="px-3 py-2 bg-destructive/10 border-t text-xs text-destructive">
          Failed to switch model: {switchMutation.error.message}
        </div>
      )}
      {deleteMutation.isError && (
        <div role="alert" className="px-3 py-2 bg-destructive/10 border-t text-xs text-destructive">
          Failed to remove {deleteMutation.variables}: {deleteMutation.error.message}
        </div>
      )}
    </div>
  );
}
