/* eslint-disable react-refresh/only-export-components */
/**
 * AnnotationContextMenu — Monaco editor context menu action for training annotations.
 *
 * Adds "Add to Training Dataset" to the right-click context menu.
 * Opens a small popover where the user selects a label and optional note.
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { createAnnotation, type Annotation } from '../../api/client';
import { ErrorNote } from '../common/ErrorNote';
import { Tag, X, Check } from 'lucide-react';

type MonacoEditor = import('monaco-editor').editor.IStandaloneCodeEditor;
type Monaco = typeof import('monaco-editor');

interface AnnotationPopoverProps {
  selection: Pick<
    Annotation,
    'filePath' | 'startLine' | 'endLine' | 'selectedText' | 'personalityId'
  >;
  position: { x: number; y: number };
  onClose: () => void;
}

const LABELS: { value: Annotation['label']; label: string }[] = [
  { value: 'good', label: 'Good' },
  { value: 'bad', label: 'Bad' },
  { value: 'instruction', label: 'Instruction' },
  { value: 'response', label: 'Response' },
];

function AnnotationPopover({ selection, position, onClose }: AnnotationPopoverProps) {
  const [label, setLabel] = useState<Annotation['label']>('good');
  const [note, setNote] = useState('');
  const queryClient = useQueryClient();
  const ref = useRef<HTMLDivElement>(null);

  const mutation = useMutation({
    mutationFn: () => createAnnotation({ ...selection, label, note: note.trim() || undefined }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['annotations'] });
      onClose();
    },
  });

  // Close on click outside
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    };
    document.addEventListener('mousedown', handler);
    return () => {
      document.removeEventListener('mousedown', handler);
    };
  }, [onClose]);

  const { selectedText } = selection;
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label="Add to Training Data"
      className="fixed z-50 bg-popover border border-border rounded-lg shadow-lg p-3 w-64"
      style={{ left: position.x, top: position.y }}
      data-testid="annotation-popover"
    >
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-medium flex items-center gap-1">
          <Tag className="w-3 h-3" />
          Add to Training Data
        </span>
        <button
          onClick={onClose}
          aria-label="Close"
          className="text-muted-foreground hover:text-foreground"
        >
          <X className="w-3 h-3" />
        </button>
      </div>

      <div className="text-xs text-muted-foreground mb-2 truncate" title={selectedText}>
        {selectedText.slice(0, 80)}
        {selectedText.length > 80 ? '...' : ''}
      </div>

      <div className="flex gap-1 mb-2">
        {LABELS.map((l) => (
          <button
            key={l.value}
            onClick={() => {
              setLabel(l.value);
            }}
            aria-pressed={label === l.value}
            className={`flex-1 px-1.5 py-1 text-xs rounded border transition-colors ${
              label === l.value
                ? 'border-primary bg-primary/10 text-primary'
                : 'border-border text-muted-foreground hover:text-foreground'
            }`}
          >
            {l.label}
          </button>
        ))}
      </div>

      <input
        className="w-full px-2 py-1 text-xs bg-muted/30 border border-border rounded-sm mb-2 focus:outline-hidden focus:ring-1 focus:ring-primary"
        placeholder="Optional note..."
        value={note}
        onChange={(e) => {
          setNote(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !mutation.isPending) mutation.mutate();
        }}
      />

      <ErrorNote error={mutation.error} className="mb-2 text-xs" />

      <button
        onClick={() => {
          mutation.mutate();
        }}
        disabled={mutation.isPending}
        className="w-full flex items-center justify-center gap-1 px-2 py-1.5 text-xs rounded-sm bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
        data-testid="annotation-save-btn"
      >
        <Check className="w-3 h-3" />
        {mutation.isPending ? 'Saving...' : 'Save Annotation'}
      </button>
    </div>
  );
}

export function useAnnotationContextMenu(filePath: string, personalityId: string | null) {
  const [popover, setPopover] = useState<Omit<AnnotationPopoverProps, 'onClose'> | null>(null);
  const close = useCallback(() => {
    setPopover(null);
  }, []);

  // The action is added once per editor, but the file can be renamed and the personality changed
  const target = useRef({ filePath, personalityId });
  useEffect(() => {
    target.current = { filePath, personalityId };
  }, [filePath, personalityId]);

  const registerAction = useCallback((editor: MonacoEditor, monaco: Monaco) => {
    editor.addAction({
      id: 'training.addAnnotation',
      label: 'Add to Training Dataset',
      contextMenuGroupId: 'navigation',
      contextMenuOrder: 99,
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyT],
      run: (ed) => {
        const range = ed.getSelection();
        const selectedText = range ? (ed.getModel()?.getValueInRange(range) ?? '') : '';
        if (!range || !selectedText.trim()) return;

        // Get screen position for popover
        const coords = ed.getScrolledVisiblePosition(range.getStartPosition());
        const rect = ed.getDomNode()?.getBoundingClientRect();
        const x = (rect?.left ?? 0) + (coords?.left ?? 100);
        const y = (rect?.top ?? 0) + (coords?.top ?? 100) + 20;

        setPopover({
          selection: {
            filePath: target.current.filePath,
            startLine: range.startLineNumber,
            endLine: range.endLineNumber,
            selectedText,
            personalityId: target.current.personalityId ?? undefined,
          },
          position: {
            x: Math.min(x, window.innerWidth - 280),
            y: Math.min(y, window.innerHeight - 300),
          },
        });
      },
    });
  }, []);

  return {
    registerAction,
    PopoverComponent: popover && <AnnotationPopover {...popover} onClose={close} />,
  };
}
