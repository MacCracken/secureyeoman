/* eslint-disable react-hooks/set-state-in-effect */
import { useState, useEffect, useCallback, useMemo } from 'react';
import { matchesShortcut } from './useKeybindings';

export interface CommandItem {
  id: string;
  label: string;
  category: 'file' | 'panel' | 'navigation' | 'personality' | 'command';
  icon: React.ReactNode;
  shortcut?: string;
  keywords?: string[];
  action: () => void;
}

export function useCommandPalette(commands: CommandItem[], shortcut = 'Ctrl+K') {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);

  const filtered = useMemo(() => {
    if (!query.trim()) return commands;
    const q = query.toLowerCase();
    return commands.filter(
      (c) =>
        c.label.toLowerCase().includes(q) ||
        c.category.toLowerCase().includes(q) ||
        c.keywords?.some((k) => k.toLowerCase().includes(q))
    );
  }, [commands, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const toggle = useCallback(() => {
    setOpen((v) => {
      if (!v) {
        setQuery('');
        setSelectedIndex(0);
      }
      return !v;
    });
  }, []);

  const close = useCallback(() => {
    setOpen(false);
    setQuery('');
    setSelectedIndex(0);
  }, []);

  const execute = useCallback(
    (index?: number) => {
      const item = filtered[index ?? selectedIndex];
      if (item) {
        item.action();
        close();
      }
    },
    [filtered, selectedIndex, close]
  );

  // Global listener for the shortcut
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (matchesShortcut(e, shortcut)) {
        e.preventDefault();
        toggle();
      }
    };
    window.addEventListener('keydown', handler);
    return () => {
      window.removeEventListener('keydown', handler);
    };
  }, [toggle, shortcut]);

  return {
    open,
    setOpen,
    query,
    setQuery,
    filtered,
    selectedIndex,
    setSelectedIndex,
    toggle,
    close,
    execute,
  };
}
