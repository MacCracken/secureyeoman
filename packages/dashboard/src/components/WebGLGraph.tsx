import { lazy, Suspense, useMemo } from 'react';

const SigmaGraph = lazy(() => import('./SigmaGraph'));

export interface WebGLGraphNode {
  id: string;
  label: string;
  color?: string;
  size?: number;
}

export interface WebGLGraphEdge {
  source: string;
  target: string;
  color?: string;
}

export type WebGLGraphLayout = 'forceatlas2' | 'dagre';

export interface WebGLGraphProps {
  nodes: WebGLGraphNode[];
  edges: WebGLGraphEdge[];
  height?: number;
  onNodeClick?: (id: string) => void;
  className?: string;
  /** Layout algorithm. 'forceatlas2' suits network/cluster graphs; 'dagre' suits trees and DAGs. Default: 'forceatlas2'. */
  layout?: WebGLGraphLayout;
}

// ── Public component ──────────────────────────────────────────────

export function WebGLGraph({
  nodes,
  edges,
  height = 400,
  onNodeClick,
  className,
  layout = 'forceatlas2',
}: WebGLGraphProps) {
  const hasWebGL = useMemo(() => {
    try {
      const canvas = document.createElement('canvas');
      // Sigma 4 renders with WebGL 2 only
      return !!canvas.getContext('webgl2');
    } catch {
      return false;
    }
  }, []);

  if (!hasWebGL) {
    return (
      <div
        className={`flex items-center justify-center bg-muted/30 rounded-lg border border-border text-muted-foreground text-sm ${className ?? ''}`}
        style={{ height }}
      >
        WebGL is not available in this environment. Graph rendering requires WebGL support.
      </div>
    );
  }

  return (
    <Suspense fallback={<div className={className} style={{ height, width: '100%' }} />}>
      <SigmaGraph
        nodes={nodes}
        edges={edges}
        height={height}
        onNodeClick={onNodeClick}
        className={className}
        layout={layout}
      />
    </Suspense>
  );
}
