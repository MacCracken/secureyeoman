import React, { useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Search,
  Brain,
  Plus,
  Trash2,
  Loader2,
  ChevronDown,
  ChevronRight,
  Database,
  Sparkles,
  BookOpen,
  User,
  FolderOpen,
  Heart,
} from 'lucide-react';
import { KnowledgeBaseTab } from './knowledge/KnowledgeBaseTab';
import MemoryHealthTab from './brain/MemoryHealthTab';
import AuditScheduleConfig from './brain/AuditScheduleConfig';
import {
  fetchMemories,
  fetchKnowledge,
  fetchPersonalities,
  searchMemories,
  addMemory,
  deleteMemory,
  deleteKnowledge,
  reindexBrain,
} from '../api/client';
import type { Memory, KnowledgeEntry } from '../types';
import { ErrorNote } from './common/ErrorNote';

interface SearchHit {
  id: string;
  kind: string;
  content: string;
  foundBy: string;
}

/** The list requests ask for the newest entries only; this is the most the server sends. */
const LIST_LIMIT = 100;
const SEARCH_LIMIT = 20;

const FOUND_BY: Record<string, string> = {
  Vector: 'Meaning',
  Hybrid: 'Meaning and words',
};

const MEMORY_TYPE_LABELS: Record<string, string> = {
  episodic: 'Episodic',
  semantic: 'Semantic',
  procedural: 'Procedural',
  preference: 'Preference',
};

/** Sentinel value meaning "show all personalities (omnipresent)" */
const ALL_PERSONALITIES = '__all__';

export function VectorMemoryExplorerPage({ embedded }: { embedded?: boolean } = {}) {
  const queryClient = useQueryClient();
  const [searchQuery, setSearchQuery] = useState('');
  const [searchType, setSearchType] = useState<'all' | 'memories' | 'knowledge'>('all');
  const [searchResults, setSearchResults] = useState<SearchHit[] | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  /** Counts the searches: only the answer to the last one is shown. */
  const lastSearch = useRef(0);
  const [activeTab, setActiveTab] = useState<
    'search' | 'memories' | 'knowledge' | 'add' | 'documents' | 'memory-health'
  >('search');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  /** Selected personality filter: ALL_PERSONALITIES or a personality id */
  const [selectedPersonalityId, setSelectedPersonalityId] = useState(ALL_PERSONALITIES);

  // Add memory form
  const [newType, setNewType] = useState<'episodic' | 'semantic' | 'procedural' | 'preference'>(
    'semantic'
  );
  const [newContent, setNewContent] = useState('');
  const [newSource, setNewSource] = useState('manual');
  const [newImportance, setNewImportance] = useState(0.5);

  const { data: personalitiesData } = useQuery({
    queryKey: ['personalities'],
    queryFn: fetchPersonalities,
    staleTime: 30000,
  });

  const personalities = personalitiesData?.personalities ?? [];

  // Resolve personalityId to pass to API: null = all, string = scoped
  const filterPersonalityId =
    selectedPersonalityId === ALL_PERSONALITIES ? undefined : selectedPersonalityId;

  const {
    data: memoriesData,
    isLoading: memoriesLoading,
    error: memoriesError,
  } = useQuery({
    queryKey: ['memories', filterPersonalityId],
    queryFn: () => fetchMemories({ personalityId: filterPersonalityId, limit: LIST_LIMIT }),
    refetchInterval: 10000,
  });

  const {
    data: knowledgeData,
    isLoading: knowledgeLoading,
    error: knowledgeError,
  } = useQuery({
    queryKey: ['knowledge', filterPersonalityId, LIST_LIMIT],
    queryFn: () => fetchKnowledge({ personalityId: filterPersonalityId, limit: LIST_LIMIT }),
    refetchInterval: 10000,
  });

  const addMutation = useMutation({
    mutationFn: addMemory,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['memories'] });
      setNewContent('');
      setNewSource('manual');
      setNewImportance(0.5);
      setActiveTab('memories');
    },
  });

  const deleteMutation = useMutation({
    mutationFn: deleteMemory,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['memories'] }),
  });

  const deleteKnowledgeMutation = useMutation({
    mutationFn: deleteKnowledge,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['knowledge'] }),
  });

  const reindexMutation = useMutation({ mutationFn: reindexBrain });
  const waiting =
    (reindexMutation.data?.memoriesCount ?? 0) + (reindexMutation.data?.knowledgeCount ?? 0);

  const memories = memoriesData?.memories ?? [];
  const knowledge = knowledgeData?.knowledge ?? [];
  const count = (rows?: unknown[]) =>
    !rows ? '-' : rows.length < LIST_LIMIT ? String(rows.length) : `${LIST_LIMIT}+`;

  /** Name of the currently selected personality (for display) */
  const selectedPersonalityName =
    selectedPersonalityId === ALL_PERSONALITIES
      ? 'All Personalities'
      : (personalities.find((p) => p.id === selectedPersonalityId)?.name ?? selectedPersonalityId);

  async function handleSearch() {
    if (!searchQuery.trim()) return;
    const thisSearch = ++lastSearch.current;
    setIsSearching(true);
    setSearchError(null);
    try {
      const wanted = {
        query: searchQuery.trim(),
        personalityId: filterPersonalityId,
        limit: SEARCH_LIMIT,
      };
      const [memoryHits, knowledgeHits] = await Promise.all([
        searchType === 'knowledge' ? [] : searchMemories(wanted),
        searchType === 'memories'
          ? []
          : fetchKnowledge({ ...wanted, search: wanted.query }).then((found) => found.knowledge),
      ]);
      if (thisSearch !== lastSearch.current) return;
      setSearchResults([
        ...memoryHits.map((hit) => ({
          id: hit.id,
          kind: MEMORY_TYPE_LABELS[hit.type] ?? hit.type,
          content: hit.content,
          foundBy: FOUND_BY[hit._matchSource ?? ''] ?? 'Words',
        })),
        ...knowledgeHits.map((hit) => ({
          id: hit.id,
          kind: `Knowledge: ${hit.topic}`,
          content: hit.content,
          foundBy: 'Words',
        })),
      ]);
    } catch (err) {
      if (thisSearch !== lastSearch.current) return;
      setSearchError(err instanceof Error ? err.message : String(err));
      setSearchResults(null);
    } finally {
      if (thisSearch === lastSearch.current) setIsSearching(false);
    }
  }

  function handleAddMemory() {
    if (!newContent.trim()) return;
    addMutation.mutate({
      type: newType,
      content: newContent.trim(),
      source: newSource || 'manual',
      importance: newImportance,
    });
  }

  const tabs = [
    { id: 'search' as const, label: 'Semantic Search', icon: <Search className="w-4 h-4" /> },
    {
      id: 'memories' as const,
      label: `Memories (${count(memoriesData?.memories)})`,
      icon: <Brain className="w-4 h-4" />,
    },
    {
      id: 'knowledge' as const,
      label: `Knowledge (${count(knowledgeData?.knowledge)})`,
      icon: <BookOpen className="w-4 h-4" />,
    },
    { id: 'add' as const, label: 'Add Entry', icon: <Plus className="w-4 h-4" /> },
    { id: 'documents' as const, label: 'Documents', icon: <FolderOpen className="w-4 h-4" /> },
    { id: 'memory-health' as const, label: 'Memory Health', icon: <Heart className="w-4 h-4" /> },
  ];

  return (
    <div className="space-y-4 sm:space-y-6 min-w-0 overflow-hidden">
      {!embedded && (
        <div>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight">Vector Memory Explorer</h1>
          <p className="text-xs sm:text-sm text-muted-foreground mt-1">
            Search by meaning and words, and manual memory management
          </p>
        </div>
      )}

      {/* Personality selector */}
      <div className="flex items-center gap-2 flex-wrap">
        <User className="w-4 h-4 text-muted-foreground shrink-0" />
        <label className="text-xs text-muted-foreground shrink-0">Personality:</label>
        <select
          value={selectedPersonalityId}
          onChange={(e) => {
            setSelectedPersonalityId(e.target.value);
            lastSearch.current++;
            setIsSearching(false);
            setSearchError(null);
            setSearchResults(null);
          }}
          className="bg-card border border-border rounded-lg text-sm py-1 px-2 min-w-[160px]"
        >
          <option value={ALL_PERSONALITIES}>All Personalities</option>
          {personalities.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        {selectedPersonalityId !== ALL_PERSONALITIES && (
          <span className="text-xs text-muted-foreground">
            Showing memories scoped to{' '}
            <span className="font-medium">{selectedPersonalityName}</span> + global
          </span>
        )}
      </div>

      {/* Stats */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-4">
        <StatCard label="Memories" value={count(memoriesData?.memories)} />
        <StatCard label="Knowledge" value={count(knowledgeData?.knowledge)} />
        <StatCard label="Search Results" value={searchResults?.length ?? '-'} />
        <div className="card p-3 sm:p-4">
          <p className="text-xs text-muted-foreground">Entries without a vector</p>
          <button
            className="text-xs mt-1 text-primary hover:underline disabled:opacity-50"
            onClick={() => {
              reindexMutation.mutate();
            }}
            disabled={reindexMutation.isPending}
          >
            {reindexMutation.isPending ? 'Reindexing...' : 'Reindex'}
          </button>
          {reindexMutation.data && (
            <p role="status" className="text-xs text-muted-foreground mt-0.5">
              {reindexMutation.data.message}
              {waiting > 0 && ` (${waiting} waiting)`}
            </p>
          )}
          <ErrorNote error={reindexMutation.error} />
        </div>
      </div>

      {/* Sub-tabs */}
      <div className="flex overflow-x-auto scrollbar-hide gap-0.5 sm:gap-1 border-b border-border -mx-1 px-1">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            onClick={() => {
              setActiveTab(tab.id);
            }}
            className={`flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 sm:py-2 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
              activeTab === tab.id
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {tab.icon}
            {tab.label}
          </button>
        ))}
      </div>

      {/* Semantic Search */}
      {activeTab === 'search' && (
        <div className="card">
          <div className="card-header flex flex-row items-center gap-2 p-3 sm:p-4!">
            <Sparkles className="w-4 h-4 text-muted-foreground" />
            <h2 className="card-title text-sm sm:text-base!">Semantic Search</h2>
            {selectedPersonalityId !== ALL_PERSONALITIES && (
              <span className="ml-auto text-xs text-muted-foreground">
                Scoped to: {selectedPersonalityName}
              </span>
            )}
          </div>
          <div className="card-content space-y-3 p-3 sm:p-4! pt-0 sm:pt-0!">
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                }}
                placeholder="Search memories and knowledge..."
                className="w-full sm:flex-1 bg-card border border-border rounded-lg text-sm py-1.5 px-3"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleSearch();
                }}
              />
              <select
                value={searchType}
                onChange={(e) => {
                  setSearchType(e.target.value as 'all' | 'memories' | 'knowledge');
                }}
                className="bg-card border border-border rounded-lg text-sm py-1.5 px-2 w-full sm:w-32"
              >
                <option value="all">All</option>
                <option value="memories">Memories</option>
                <option value="knowledge">Knowledge</option>
              </select>
              <button
                className="btn-ghost text-xs px-3 py-1.5 flex items-center justify-center gap-1 bg-primary/10 text-primary w-full sm:w-auto"
                onClick={() => void handleSearch()}
                disabled={isSearching || !searchQuery.trim()}
              >
                {isSearching ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Search className="w-3.5 h-3.5" />
                )}
                Search
              </button>
            </div>

            {searchError && (
              <div
                role="alert"
                className="border border-destructive/30 bg-destructive/10 rounded-lg p-3 text-sm text-destructive"
              >
                {searchError}
              </div>
            )}

            {searchResults?.length === 0 && (
              <div className="text-center py-8 text-muted-foreground text-sm">
                No similar entries found.
              </div>
            )}

            {searchResults && searchResults.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b text-left text-muted-foreground">
                      <th className="py-2 pr-3">Type</th>
                      <th className="py-2 pr-3">Content</th>
                      <th className="py-2">Found by</th>
                    </tr>
                  </thead>
                  <tbody>
                    {searchResults.map((hit) => (
                      <tr key={hit.id} className="border-b hover:bg-muted/30">
                        <td className="py-2 pr-3 text-xs">{hit.kind}</td>
                        <td className="py-2 pr-3 wrap-break-word">{hit.content.slice(0, 200)}</td>
                        <td className="py-2 text-xs text-muted-foreground">{hit.foundBy}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Memories List */}
      {activeTab === 'memories' && (
        <div className="card">
          <div className="card-header flex flex-row items-center gap-2 p-3 sm:p-4!">
            <Database className="w-4 h-4 text-muted-foreground" />
            <h2 className="card-title text-sm sm:text-base!">Memories</h2>
            {selectedPersonalityId !== ALL_PERSONALITIES && (
              <span className="ml-auto text-xs text-muted-foreground">
                Scoped to: {selectedPersonalityName}
              </span>
            )}
          </div>
          <div className="card-content p-3 sm:p-4! pt-0 sm:pt-0!">
            {memoriesLoading ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
              </div>
            ) : memoriesError ? (
              <FailureNote text={`The memories could not be loaded: ${memoriesError.message}`} />
            ) : memories.length === 0 ? (
              <div className="text-center py-12 text-muted-foreground text-sm">
                No memories stored
                {selectedPersonalityId !== ALL_PERSONALITIES
                  ? ` for ${selectedPersonalityName}`
                  : ''}
                .
              </div>
            ) : (
              <div className="space-y-0">
                {deleteMutation.error && (
                  <FailureNote text={`Not deleted: ${deleteMutation.error.message}`} />
                )}
                {memories.map((mem: Memory) => {
                  const expanded = expandedId === mem.id;
                  const memPersonalityName =
                    mem.personalityId == null
                      ? 'Global'
                      : (personalities.find((p) => p.id === mem.personalityId)?.name ??
                        mem.personalityId);
                  return (
                    <React.Fragment key={mem.id}>
                      <div
                        className="flex items-center gap-2 py-2 px-1 border-b hover:bg-muted/30 cursor-pointer"
                        onClick={() => {
                          setExpandedId(expanded ? null : mem.id);
                        }}
                      >
                        {expanded ? (
                          <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5 text-muted-foreground" />
                        )}
                        <span className="text-xs bg-primary/10 text-primary px-1.5 py-0.5 rounded-sm">
                          {MEMORY_TYPE_LABELS[mem.type] ?? mem.type}
                        </span>
                        {selectedPersonalityId === ALL_PERSONALITIES && (
                          <span className="text-xs bg-muted text-muted-foreground px-1.5 py-0.5 rounded-sm shrink-0">
                            {memPersonalityName}
                          </span>
                        )}
                        <span className="text-sm flex-1 truncate">{mem.content.slice(0, 80)}</span>
                        <span className="text-xs text-muted-foreground">
                          {mem.importance.toFixed(2)}
                        </span>
                      </div>
                      {expanded && (
                        <div className="bg-muted/20 p-3 border-b text-xs space-y-1">
                          <div>
                            <span className="font-medium">ID:</span> {mem.id}
                          </div>
                          <div>
                            <span className="font-medium">Personality:</span> {memPersonalityName}
                          </div>
                          <div>
                            <span className="font-medium">Source:</span> {mem.source}
                          </div>
                          <div>
                            <span className="font-medium">Importance:</span> {mem.importance}
                          </div>
                          <div>
                            <span className="font-medium">Created:</span>{' '}
                            {new Date(mem.createdAt).toLocaleString()}
                          </div>
                          <div>
                            <span className="font-medium">Content:</span>
                          </div>
                          <pre className="mt-1 p-2 bg-muted rounded-sm text-xs overflow-auto max-h-40 whitespace-pre-wrap wrap-break-word">
                            {mem.content}
                          </pre>
                          <button
                            className="btn-ghost text-xs px-2 py-1 mt-1 flex items-center gap-1 text-destructive hover:bg-destructive/10"
                            onClick={(e) => {
                              e.stopPropagation();
                              deleteMutation.mutate(mem.id);
                            }}
                            disabled={deleteMutation.isPending}
                          >
                            <Trash2 className="w-3 h-3" /> Delete
                          </button>
                        </div>
                      )}
                    </React.Fragment>
                  );
                })}
                {memories.length === LIST_LIMIT && (
                  <div className="text-center py-2 text-xs text-muted-foreground">
                    Only the {LIST_LIMIT} newest are listed. The search looks through all of them.
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Knowledge List */}
      {activeTab === 'knowledge' && (
        <div className="card">
          <div className="card-header flex flex-row items-center gap-2 p-3 sm:p-4!">
            <BookOpen className="w-4 h-4 text-muted-foreground" />
            <h2 className="card-title text-sm sm:text-base!">Knowledge</h2>
            {selectedPersonalityId !== ALL_PERSONALITIES && (
              <span className="ml-auto text-xs text-muted-foreground">
                Scoped to: {selectedPersonalityName}
              </span>
            )}
          </div>
          <div className="card-content p-3 sm:p-4! pt-0 sm:pt-0!">
            {knowledgeLoading ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
              </div>
            ) : knowledgeError ? (
              <FailureNote text={`The knowledge could not be loaded: ${knowledgeError.message}`} />
            ) : knowledge.length === 0 ? (
              <div className="text-center py-12 text-muted-foreground text-sm">
                No knowledge entries stored
                {selectedPersonalityId !== ALL_PERSONALITIES
                  ? ` for ${selectedPersonalityName}`
                  : ''}
                .
              </div>
            ) : (
              <div className="space-y-0">
                {deleteKnowledgeMutation.error && (
                  <FailureNote text={`Not deleted: ${deleteKnowledgeMutation.error.message}`} />
                )}
                {knowledge.map((entry: KnowledgeEntry) => {
                  const expanded = expandedId === entry.id;
                  const entryPersonalityName =
                    entry.personalityId == null
                      ? 'Global'
                      : (personalities.find((p) => p.id === entry.personalityId)?.name ??
                        entry.personalityId);
                  return (
                    <React.Fragment key={entry.id}>
                      <div
                        className="flex items-center gap-2 py-2 px-1 border-b hover:bg-muted/30 cursor-pointer"
                        onClick={() => {
                          setExpandedId(expanded ? null : entry.id);
                        }}
                      >
                        {expanded ? (
                          <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5 text-muted-foreground" />
                        )}
                        <span className="text-xs bg-blue-500/10 text-blue-500 px-1.5 py-0.5 rounded-sm">
                          {entry.topic}
                        </span>
                        {selectedPersonalityId === ALL_PERSONALITIES && (
                          <span className="text-xs bg-muted text-muted-foreground px-1.5 py-0.5 rounded-sm shrink-0">
                            {entryPersonalityName}
                          </span>
                        )}
                        <span className="text-sm flex-1 truncate">
                          {entry.content.slice(0, 80)}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {entry.confidence.toFixed(2)}
                        </span>
                      </div>
                      {expanded && (
                        <div className="bg-muted/20 p-3 border-b text-xs space-y-1">
                          <div>
                            <span className="font-medium">ID:</span> {entry.id}
                          </div>
                          <div>
                            <span className="font-medium">Personality:</span> {entryPersonalityName}
                          </div>
                          <div>
                            <span className="font-medium">Source:</span> {entry.source}
                          </div>
                          <div>
                            <span className="font-medium">Confidence:</span> {entry.confidence}
                          </div>
                          <div>
                            <span className="font-medium">Created:</span>{' '}
                            {new Date(entry.createdAt).toLocaleString()}
                          </div>
                          <div>
                            <span className="font-medium">Content:</span>
                          </div>
                          <pre className="mt-1 p-2 bg-muted rounded-sm text-xs overflow-auto max-h-40 whitespace-pre-wrap wrap-break-word">
                            {entry.content}
                          </pre>
                          <button
                            className="btn-ghost text-xs px-2 py-1 mt-1 flex items-center gap-1 text-destructive hover:bg-destructive/10"
                            onClick={(e) => {
                              e.stopPropagation();
                              deleteKnowledgeMutation.mutate(entry.id);
                            }}
                            disabled={deleteKnowledgeMutation.isPending}
                          >
                            <Trash2 className="w-3 h-3" /> Delete
                          </button>
                        </div>
                      )}
                    </React.Fragment>
                  );
                })}
                {knowledge.length === LIST_LIMIT && (
                  <div className="text-center py-2 text-xs text-muted-foreground">
                    Only {LIST_LIMIT} entries are listed. The search looks through all of them.
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Add Memory */}
      {activeTab === 'add' && (
        <div className="card">
          <div className="card-header flex flex-row items-center gap-2 p-3 sm:p-4!">
            <Plus className="w-4 h-4 text-muted-foreground" />
            <h2 className="card-title text-sm sm:text-base!">Add Memory Entry</h2>
          </div>
          <div className="card-content space-y-3 p-3 sm:p-4! pt-0 sm:pt-0!">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="text-xs text-muted-foreground block mb-1">Type</label>
                <select
                  value={newType}
                  onChange={(e) => {
                    setNewType(e.target.value as typeof newType);
                  }}
                  className="bg-card border border-border rounded-lg text-sm py-1.5 px-2 w-full"
                >
                  <option value="semantic">Semantic</option>
                  <option value="episodic">Episodic</option>
                  <option value="procedural">Procedural</option>
                  <option value="preference">Preference</option>
                </select>
              </div>
              <div>
                <label className="text-xs text-muted-foreground block mb-1">Source</label>
                <input
                  type="text"
                  value={newSource}
                  onChange={(e) => {
                    setNewSource(e.target.value);
                  }}
                  aria-label="Source"
                  className="bg-card border border-border rounded-lg text-sm py-1.5 px-3 w-full"
                />
              </div>
              <div>
                <label className="text-xs text-muted-foreground block mb-1">Importance (0-1)</label>
                <input
                  type="number"
                  min={0}
                  max={1}
                  step={0.05}
                  value={newImportance}
                  onChange={(e) => {
                    setNewImportance(parseFloat(e.target.value) || 0.5);
                  }}
                  aria-label="Importance (0-1)"
                  className="bg-card border border-border rounded-lg text-sm py-1.5 px-3 w-full"
                />
              </div>
            </div>
            <div>
              <label className="text-xs text-muted-foreground block mb-1">Content</label>
              <textarea
                value={newContent}
                onChange={(e) => {
                  setNewContent(e.target.value);
                }}
                placeholder="Enter memory content..."
                rows={4}
                className="w-full bg-card border border-border rounded-lg text-sm py-2 px-3 resize-y"
              />
            </div>
            <div className="flex justify-end">
              <button
                className="btn-ghost text-sm px-4 py-2 flex items-center gap-2 bg-primary/10 text-primary hover:bg-primary/20"
                onClick={handleAddMemory}
                disabled={addMutation.isPending || !newContent.trim()}
              >
                {addMutation.isPending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Plus className="w-4 h-4" />
                )}
                Add Memory
              </button>
            </div>
            {addMutation.isError && (
              <div className="border border-destructive/30 bg-destructive/10 rounded-lg p-2 text-xs text-destructive">
                Failed to add memory:{' '}
                {addMutation.error instanceof Error ? addMutation.error.message : 'Unknown error'}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Documents tab */}
      {activeTab === 'documents' && <KnowledgeBaseTab />}

      {activeTab === 'memory-health' && (
        <div className="space-y-4">
          <MemoryHealthTab />
          <AuditScheduleConfig />
        </div>
      )}
    </div>
  );
}

function FailureNote({ text }: { text: string }) {
  return (
    <p role="alert" className="py-4 text-center text-sm text-destructive">
      {text}
    </p>
  );
}

function StatCard({
  label,
  value,
  color,
}: {
  label: string;
  value: string | number;
  color?: string;
}) {
  return (
    <div className="card p-3 sm:p-4">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={`text-lg sm:text-xl font-bold mt-0.5 ${color ?? ''}`}>{value}</p>
    </div>
  );
}
