/**
 * Global Search Bar
 *
 * Searches the newest tasks and security events. The server has no text search for them, so
 * the bar loads a page of each and says how far it looked.
 * Keyboard shortcut: Ctrl+K / Cmd+K to focus.
 */

import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Search, X, Clock, Shield, FileText, Loader2 } from 'lucide-react';
import { fetchTasks, fetchSecurityEvents } from '../api/client';

/** The most tasks the server sends at once. */
const SEARCHED = 100;
const MAX_RESULTS = 10;

interface SearchResult {
  id: string;
  category: 'task' | 'security';
  title: string;
  subtitle?: string;
  route: string;
}

export function SearchBar() {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  // Ctrl+K / Cmd+K shortcut
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        inputRef.current?.focus();
        setOpen(true);
      }
      if (e.key === 'Escape') {
        setOpen(false);
        inputRef.current?.blur();
      }
    };
    document.addEventListener('keydown', handler);
    return () => {
      document.removeEventListener('keydown', handler);
    };
  }, []);

  // Click outside to close
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => {
      document.removeEventListener('mousedown', handler);
    };
  }, []);

  const term = query.trim().toLowerCase();
  const active = open && term !== '';
  const tasks = useQuery({
    queryKey: ['search', 'tasks'],
    queryFn: () => fetchTasks({ limit: SEARCHED }),
    enabled: active,
  });
  const events = useQuery({
    queryKey: ['search', 'security-events'],
    queryFn: () => fetchSecurityEvents({ limit: SEARCHED }),
    enabled: active,
  });
  const loading = tasks.isLoading || events.isLoading;

  const has = (text?: string) => !!text?.toLowerCase().includes(term);
  const matches: SearchResult[] = !active
    ? []
    : [
        ...(tasks.data?.tasks ?? [])
          .filter((task) => has(task.name) || has(task.description))
          .map((task) => ({
            id: task.id,
            category: 'task' as const,
            title: task.name,
            subtitle: `${task.status} - ${task.type}`,
            route: '/tasks',
          })),
        ...(events.data?.events ?? [])
          .filter((event) => has(event.message) || has(event.type))
          .map((event) => ({
            id: event.id,
            category: 'security' as const,
            title: event.type.replace(/_/g, ' '),
            subtitle: event.message,
            route: '/security',
          })),
      ];
  const results = matches.slice(0, MAX_RESULTS);

  const failures = [
    tasks.error && `The tasks could not be searched: ${tasks.error.message}`,
    events.error && `The security events could not be searched: ${events.error.message}`,
  ].filter((text) => text !== null);
  const partial = [
    tasks.data && tasks.data.total > SEARCHED && 'tasks',
    events.data && events.data.total > SEARCHED && 'security events',
  ].filter(Boolean);

  const handleSelect = (result: SearchResult) => {
    void navigate(result.route);
    setOpen(false);
    setQuery('');
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((i) => Math.min(i + 1, results.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter' && selectedIndex >= 0 && results[selectedIndex]) {
      handleSelect(results[selectedIndex]);
    }
  };

  const categoryIcon = (cat: string) => {
    switch (cat) {
      case 'task':
        return <Clock className="w-4 h-4 text-muted-foreground" />;
      case 'security':
        return <Shield className="w-4 h-4 text-muted-foreground" />;
      default:
        return <FileText className="w-4 h-4 text-muted-foreground" />;
    }
  };

  const groupedResults = results.reduce<Record<string, SearchResult[]>>((acc, r) => {
    (acc[r.category] ??= []).push(r);
    return acc;
  }, {});

  const categoryLabels: Record<string, string> = {
    task: 'Tasks',
    security: 'Security Events',
  };

  return (
    <div ref={containerRef} className="relative">
      <div className="flex items-center gap-2 px-3 py-1.5 border rounded-md bg-background text-sm">
        <Search className="w-4 h-4 text-muted-foreground shrink-0" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
            setSelectedIndex(-1);
          }}
          onFocus={() => {
            setOpen(true);
          }}
          onKeyDown={handleKeyDown}
          placeholder="Search... (Ctrl+K)"
          className="bg-transparent outline-hidden w-32 sm:w-48 placeholder:text-muted-foreground"
          aria-label="Global search"
          role="combobox"
          aria-expanded={open && (results.length > 0 || loading)}
          aria-haspopup="listbox"
          aria-controls="search-results-listbox"
          aria-activedescendant={
            selectedIndex >= 0 ? `search-result-${results[selectedIndex]?.id}` : undefined
          }
        />
        {query && (
          <button
            onClick={() => {
              setQuery('');
            }}
            className="text-muted-foreground hover:text-foreground"
            aria-label="Clear search"
          >
            <X className="w-3 h-3" />
          </button>
        )}
      </div>

      {/* Results dropdown */}
      {open && query.trim() && (
        <div
          id="search-results-listbox"
          className="absolute top-full left-0 right-0 mt-1 bg-card border rounded-md shadow-lg z-50 max-h-80 overflow-y-auto"
          role="listbox"
        >
          {loading && results.length === 0 && (
            <div className="px-4 py-3 text-sm text-muted-foreground flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" />
              Searching...
            </div>
          )}

          {failures.map((text) => (
            <div key={text} role="alert" className="px-4 py-3 text-sm text-destructive">
              {text}
            </div>
          ))}

          {!loading && failures.length < 2 && results.length === 0 && (
            <div className="px-4 py-3 text-sm text-muted-foreground">No results found</div>
          )}

          {Object.entries(groupedResults).map(([category, items]) => (
            <div key={category}>
              <div className="px-3 py-1.5 text-xs font-medium text-muted-foreground uppercase tracking-wide bg-muted/30">
                {categoryLabels[category] ?? category}
              </div>
              {items.map((result, _idx) => {
                const flatIndex = results.indexOf(result);
                return (
                  <button
                    key={result.id}
                    id={`search-result-${result.id}`}
                    onClick={() => {
                      handleSelect(result);
                    }}
                    className={`w-full text-left px-3 py-2 flex items-center gap-3 hover:bg-muted/50 transition-colors ${
                      flatIndex === selectedIndex ? 'bg-muted/50' : ''
                    }`}
                    role="option"
                    aria-selected={flatIndex === selectedIndex}
                  >
                    {categoryIcon(result.category)}
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium truncate">{result.title}</p>
                      {result.subtitle && (
                        <p className="text-xs text-muted-foreground truncate">{result.subtitle}</p>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          ))}

          {matches.length > MAX_RESULTS && (
            <div className="px-3 py-1.5 text-xs text-muted-foreground">
              The first {MAX_RESULTS} of {matches.length} matches
            </div>
          )}
          {!loading && partial.length > 0 && (
            <div className="px-3 py-1.5 text-xs text-muted-foreground">
              Only the {SEARCHED} newest {partial.join(' and ')} were searched.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
