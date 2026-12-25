/**
 * Interactive Excalidraw Canvas Widget — Phase 117-B
 *
 * Three view modes: Draw (interactive editor) | JSON | SVG
 * Supports AI → Editor push via WebSocket.
 *
 * A drawing is kept with the canvas only: the server has no route that stores one in the knowledge
 * base, and does not return the scene of one that is there.
 */

import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import { ExcalidrawEditorLazy } from './ExcalidrawEditorLazy';
import { useWebSocket } from '../../../hooks/useWebSocket';
import { sanitizeSvg } from '../../../utils/sanitize';

// ── Types ────────────────────────────────────────────────────────────

interface ExcalidrawElement {
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  strokeColor?: string;
  backgroundColor?: string;
  fillStyle?: string;
  text?: string;
  originalText?: string;
  fontSize?: number;
  fontFamily?: number;
  points?: number[][];
  startBinding?: { elementId: string } | null;
  endBinding?: { elementId: string } | null;
  roundness?: { type: number } | null;
  id?: string;
}

interface ExcalidrawScene {
  type?: string;
  version?: number;
  elements: ExcalidrawElement[];
  appState?: Record<string, unknown>;
}

export interface ExcalidrawWidgetProps {
  sceneJson?: string;
  documentId?: string;
  nodeId?: string;
  onConfigChange?: (config: {
    excalidrawSceneJson?: string;
    excalidrawDocumentId?: string;
  }) => void;
}

type ViewMode = 'draw' | 'json' | 'svg';

// ── SVG Renderer (read-only preview) ─────────────────────────────────

function renderSceneSvg(scene: ExcalidrawScene): string {
  const elements = scene.elements ?? [];
  if (elements.length === 0) {
    return '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><text x="20" y="50" font-size="14" fill="#666">Empty scene</text></svg>';
  }

  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const el of elements) {
    const x = el.x ?? 0;
    const y = el.y ?? 0;
    const w = el.width ?? 100;
    const h = el.height ?? 50;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + w);
    maxY = Math.max(maxY, y + h);
  }

  const pad = 20;
  const vw = maxX - minX + pad * 2;
  const vh = maxY - minY + pad * 2;

  const shapes: string[] = [];
  for (const el of elements) {
    const x = (el.x ?? 0) - minX + pad;
    const y = (el.y ?? 0) - minY + pad;
    const w = el.width ?? 100;
    const h = el.height ?? 50;
    const stroke = sanitizeSvgColor(el.strokeColor ?? '#1e1e1e');
    const fill =
      el.backgroundColor === 'transparent' || !el.backgroundColor
        ? 'none'
        : sanitizeSvgColor(el.backgroundColor);

    switch (el.type) {
      case 'rectangle':
        shapes.push(
          `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}" stroke="${stroke}" stroke-width="1.5" rx="${el.roundness ? 8 : 0}" />`
        );
        break;
      case 'ellipse':
        shapes.push(
          `<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}" fill="${fill}" stroke="${stroke}" stroke-width="1.5" />`
        );
        break;
      case 'diamond': {
        const cx = x + w / 2,
          cy = y + h / 2;
        shapes.push(
          `<polygon points="${cx},${y} ${x + w},${cy} ${cx},${y + h} ${x},${cy}" fill="${fill}" stroke="${stroke}" stroke-width="1.5" />`
        );
        break;
      }
      case 'text': {
        const fontSize = el.fontSize ?? 16;
        const text = el.text ?? el.originalText ?? '';
        shapes.push(
          `<text x="${x}" y="${y + fontSize}" font-size="${fontSize}" fill="${stroke}" font-family="sans-serif">${escapeHtml(text)}</text>`
        );
        break;
      }
      case 'arrow':
      case 'line': {
        const pts = el.points ?? [
          [0, 0],
          [w, 0],
        ];
        if (pts.length >= 2) {
          const x1 = x + (pts[0]?.[0] ?? 0);
          const y1 = y + (pts[0]?.[1] ?? 0);
          const x2 = x + (pts[pts.length - 1]?.[0] ?? 0);
          const y2 = y + (pts[pts.length - 1]?.[1] ?? 0);
          shapes.push(
            `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="1.5" />`
          );
          if (el.type === 'arrow') {
            shapes.push(`<circle cx="${x2}" cy="${y2}" r="3" fill="${stroke}" />`);
          }
        }
        break;
      }
      default:
        shapes.push(
          `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#ccc" stroke-width="1" stroke-dasharray="4" />`
        );
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${vw} ${vh}" width="${vw}" height="${vh}">${shapes.join('')}</svg>`;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Validate SVG attribute values (colors, numeric) to prevent attribute injection */
function sanitizeSvgColor(value: string): string {
  // Allow hex colors, named CSS colors (alpha only), rgb/rgba, hsl/hsla, 'none', 'transparent'
  if (/^#[0-9a-fA-F]{3,8}$/.test(value)) return value;
  if (/^[a-zA-Z]{1,20}$/.test(value)) return value;
  if (/^(rgb|hsl)a?\([0-9.,% ]+\)$/.test(value)) return value;
  if (value === 'none' || value === 'transparent') return value;
  return '#1e1e1e'; // safe fallback
}

function parseScene(text: string): ExcalidrawScene | null {
  try {
    return JSON.parse(text) as ExcalidrawScene | null;
  } catch {
    return null;
  }
}

// ── Component ────────────────────────────────────────────────────────

export function ExcalidrawWidget({
  sceneJson,
  documentId,
  nodeId: _nodeId,
  onConfigChange,
}: ExcalidrawWidgetProps) {
  // Text that is no scene can only be shown as text: the editor would replace it with an empty one.
  const [viewMode, setViewMode] = useState<ViewMode>(() =>
    sceneJson?.trim() && !parseScene(sceneJson) ? 'json' : 'draw'
  );
  const [jsonText, setJsonText] = useState(sceneJson ?? '');
  const [error, setError] = useState<string | null>(null);

  const excalidrawAPIRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const sceneDataRef = useRef<{
    elements: readonly Record<string, unknown>[];
    appState: Record<string, unknown>;
  } | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // WebSocket for AI → Editor push
  const { lastMessage, subscribe } = useWebSocket('/ws/metrics');

  useEffect(() => {
    subscribe(['excalidraw']);
  }, [subscribe]);

  // Push AI-generated scenes into live editor
  useEffect(() => {
    if (lastMessage?.channel !== 'excalidraw') return;
    const payload = lastMessage.payload as {
      documentId?: string;
      scene?: ExcalidrawScene;
      source?: string;
    };
    if (!payload.scene) return;
    // If nodeId-linked to a specific document, only accept matching ones
    if (documentId && payload.documentId && payload.documentId !== documentId) return;

    const elements = payload.scene.elements ?? [];
    excalidrawAPIRef.current?.updateScene({ elements: elements as never[] });
    setJsonText(JSON.stringify(payload.scene, null, 2));
  }, [lastMessage, documentId]);

  // Theme detection
  const theme = useMemo<'light' | 'dark'>(() => {
    if (typeof document === 'undefined') return 'light';
    return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
  }, []);

  // Parse scene for SVG mode
  const scene = useMemo(() => parseScene(jsonText), [jsonText]);

  const svgString = useMemo(() => {
    if (!scene) return null;
    try {
      return renderSceneSvg(scene);
    } catch {
      return null;
    }
  }, [scene]);

  // Excalidraw reads its initial data once, when it mounts, and reports it back as a change. It
  // mounts each time Draw mode is entered, so it needs the scene as it is at that moment.
  const initialData = useMemo(() => {
    if (!scene) return undefined;
    return { elements: scene.elements as unknown as readonly Record<string, unknown>[] };
  }, [viewMode]); // eslint-disable-line react-hooks/exhaustive-deps -- only when it mounts

  // ── Draw mode onChange (debounced) ─────────────────────────────────

  const storeDrawing = useCallback(() => {
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = null;
    const sceneStr = JSON.stringify({ elements: sceneDataRef.current?.elements ?? [] }, null, 2);
    setJsonText(sceneStr);
    // Excalidraw reports a change whenever it renders. Storing an unchanged scene renders it again,
    // and so on without end, and a canvas that never rests is never saved.
    if (sceneStr === sceneJson) return;
    onConfigChange?.({ excalidrawSceneJson: sceneStr, excalidrawDocumentId: documentId });
  }, [sceneJson, documentId, onConfigChange]);

  const handleEditorChange = useCallback(
    (elements: readonly Record<string, unknown>[], appState: Record<string, unknown>) => {
      sceneDataRef.current = { elements, appState };

      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = setTimeout(storeDrawing, 500);
    },
    [storeDrawing]
  );

  // Cleanup timer
  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    };
  }, []);

  const handleJsonChange = useCallback(
    (val: string) => {
      setJsonText(val);
      onConfigChange?.({ excalidrawSceneJson: val, excalidrawDocumentId: documentId });
    },
    [documentId, onConfigChange]
  );

  const handleModeSwitch = useCallback(
    (mode: ViewMode) => {
      // The other modes show the text, so the last strokes have to be in it.
      if (debounceTimerRef.current) storeDrawing();
      if (mode === 'draw' && !scene && jsonText.trim()) {
        // The editor would start empty and replace the text with its empty scene.
        setError('The JSON is not a valid scene');
        return;
      }
      setError(null);
      setViewMode(mode);
    },
    [storeDrawing, scene, jsonText]
  );

  const handleExcalidrawAPI = useCallback((api: ExcalidrawImperativeAPI) => {
    excalidrawAPIRef.current = api;
  }, []);

  // ── Render ─────────────────────────────────────────────────────────

  return (
    <div className="flex flex-col h-full">
      {/* Toolbar */}
      <div className="flex items-center gap-1 px-2 py-1 border-b text-xs">
        <div className="flex rounded-sm overflow-hidden border mr-1">
          {(['draw', 'json', 'svg'] as const).map((mode) => (
            <button
              key={mode}
              onClick={() => {
                handleModeSwitch(mode);
              }}
              className={`px-2 py-0.5 text-xs capitalize ${
                viewMode === mode
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-muted hover:bg-muted/80 text-foreground'
              }`}
            >
              {mode === 'draw' ? 'Draw' : mode.toUpperCase()}
            </button>
          ))}
        </div>
        {error && <span className="text-destructive">{error}</span>}
      </div>

      {/* Content */}
      <div className="flex-1 overflow-hidden relative">
        {viewMode === 'draw' ? (
          <div
            className="nodrag nowheel w-full h-full"
            style={{ position: 'relative', isolation: 'isolate' }}
          >
            <ExcalidrawEditorLazy
              initialData={initialData}
              onChange={handleEditorChange}
              theme={theme}
              excalidrawAPI={handleExcalidrawAPI}
            />
          </div>
        ) : viewMode === 'json' ? (
          <textarea
            className="w-full h-full p-2 font-mono text-xs bg-background text-foreground resize-none outline-hidden"
            value={jsonText}
            onChange={(e) => {
              handleJsonChange(e.target.value);
            }}
            placeholder='{"type":"excalidraw","version":2,"elements":[...]}'
            spellCheck={false}
          />
        ) : svgString ? (
          <div
            className="p-2 overflow-auto h-full"
            dangerouslySetInnerHTML={{ __html: sanitizeSvg(svgString) }}
          />
        ) : (
          <div className="flex items-center justify-center h-full text-xs text-muted-foreground">
            {jsonText ? 'Invalid scene JSON' : 'Draw something or paste JSON to preview'}
          </div>
        )}
      </div>
    </div>
  );
}
