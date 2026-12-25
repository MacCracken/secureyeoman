/**
 * SigmaGraph — the Sigma renderer behind WebGLGraph.
 *
 * Sigma 4 reads WebGL2RenderingContext while its module loads, so WebGLGraph loads this
 * file lazily, once it knows the browser has WebGL 2.
 */

import { useEffect } from 'react';
import { SigmaContainer, useLoadGraph, useRegisterEvents, useSigma } from '@react-sigma/core';
import { DEFAULT_STYLES } from 'sigma';
import DirectedGraph from 'graphology';
import forceAtlas2 from 'graphology-layout-forceatlas2';
import dagre from '@dagrejs/dagre';
import '@react-sigma/core/lib/style.css';
import { useTheme } from '../hooks/useTheme';
import type {
  WebGLGraphEdge,
  WebGLGraphLayout,
  WebGLGraphNode,
  WebGLGraphProps,
} from './WebGLGraph';

// ── Styles ────────────────────────────────────────────────────────

function graphStyles(labelColor: string) {
  return {
    nodes: [
      DEFAULT_STYLES.nodes,
      {
        color: { attribute: 'color', defaultValue: '#6366f1' },
        labelFont: 'Inter, system-ui, sans-serif',
        labelSize: 12,
        // The box behind a hovered label is white in every theme, so that label stays black
        labelColor: { whenState: 'isHovered' as const, then: '#000', else: labelColor },
        // Hover halo as tight as Sigma 2 drew it
        backdropPadding: 2,
        backdropShadowBlur: 8,
      },
    ],
    edges: [
      DEFAULT_STYLES.edges,
      {
        color: { attribute: 'color', defaultValue: '#888' },
        size: { attribute: 'size', defaultValue: 0.5 },
      },
    ],
  };
}

/** A theme variable ("210 40% 98%") as rgb(): Sigma 4 does not know hsl() and draws it black. */
function hslChannelsToRgb(channels: string): string | null {
  const [h, s, l] = channels.split(/\s+/).map(parseFloat);
  if (![h, s, l].every(Number.isFinite)) return null;
  const channel = (n: number) => {
    const k = (n + h / 30) % 12;
    const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
    return Math.round(255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return `rgb(${channel(0)}, ${channel(8)}, ${channel(4)})`;
}

/** Labels are drawn on a canvas, black by default. They take the theme's text colour instead. */
function ThemedLabels() {
  const { theme, isDark } = useTheme();
  const sigma = useSigma();

  useEffect(() => {
    const foreground = getComputedStyle(document.documentElement)
      .getPropertyValue('--foreground')
      .trim();
    sigma.setStyles(graphStyles(hslChannelsToRgb(foreground) ?? '#000'));
  }, [theme, isDark, sigma]);

  return null;
}

// ── Graph loader — must live inside SigmaContainer to access context hooks ──

function GraphLoader({
  nodes,
  edges,
  onNodeClick,
  layout = 'forceatlas2',
}: {
  nodes: WebGLGraphNode[];
  edges: WebGLGraphEdge[];
  onNodeClick?: (id: string) => void;
  layout?: WebGLGraphLayout;
}) {
  const loadGraph = useLoadGraph();
  const registerEvents = useRegisterEvents();

  useEffect(() => {
    const graph = new DirectedGraph();

    for (const node of nodes) {
      graph.addNode(node.id, {
        label: node.label,
        color: node.color ?? '#6366f1',
        size: node.size ?? 6,
        x: Math.random(),
        y: Math.random(),
      });
    }

    for (const edge of edges) {
      if (graph.hasNode(edge.source) && graph.hasNode(edge.target)) {
        graph.addEdge(edge.source, edge.target, {
          color: edge.color ?? '#888',
        });
      }
    }

    if (graph.order > 1) {
      if (layout === 'dagre') {
        // Hierarchical top-down layout via Dagre — ideal for trees and DAGs.
        const g = new dagre.graphlib.Graph();
        g.setGraph({ rankdir: 'TB', nodesep: 60, ranksep: 80 });
        g.setDefaultEdgeLabel(() => ({}));

        for (const node of nodes) {
          g.setNode(node.id, { width: 30, height: 30 });
        }
        for (const edge of edges) {
          g.setEdge(edge.source, edge.target);
        }

        // When two sibling orders are equally good, Dagre 3 picks the mirrored one. A tree has
        // no crossings to reduce, so skip that step and keep siblings in the order given.
        const isTree = new Set(edges.map((e) => e.target)).size === edges.length;
        dagre.layout(g, { disableOptimalOrderHeuristic: isTree });

        for (const id of g.nodes()) {
          const pos = g.node(id);
          graph.setNodeAttribute(id, 'x', pos.x);
          graph.setNodeAttribute(id, 'y', pos.y);
        }
      } else {
        forceAtlas2.assign(graph, {
          iterations: 100,
          settings: { gravity: 1, scalingRatio: 2 },
        });
      }
    }

    loadGraph(graph);
  }, [nodes, edges, loadGraph, layout]);

  useEffect(() => {
    registerEvents({
      clickNode: ({ node }: { node: string }) => {
        onNodeClick?.(node);
      },
    });
  }, [registerEvents, onNodeClick]);

  return null;
}

// ── Renderer ──────────────────────────────────────────────────────

export default function SigmaGraph({
  nodes,
  edges,
  height,
  onNodeClick,
  className,
  layout,
}: WebGLGraphProps) {
  return (
    <SigmaContainer
      // react-sigma's stylesheet paints the graph white; let the themed page show through.
      style={{ height, width: '100%', backgroundColor: 'transparent' }}
      className={className}
      options={{
        settings: {
          renderEdgeLabels: false,
          minCameraRatio: 0.1,
          maxCameraRatio: 10,
          // Node and edge sizes are pixels here; Sigma 4 reads them as graph units by default
          itemSizesReference: 'screen',
          enableCameraMouseRotation: false,
        },
        styles: graphStyles('#000'),
      }}
    >
      <GraphLoader nodes={nodes} edges={edges} onNodeClick={onNodeClick} layout={layout} />
      <ThemedLabels />
    </SigmaContainer>
  );
}
