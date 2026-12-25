/**
 * SigmaGraph — the Sigma renderer behind WebGLGraph.
 *
 * Sigma 4 reads WebGL2RenderingContext while its module loads, so WebGLGraph loads this
 * file lazily, once it knows the browser has WebGL 2.
 */

import { useEffect } from 'react';
import { SigmaContainer, useLoadGraph, useRegisterEvents } from '@react-sigma/core';
import { DEFAULT_STYLES } from 'sigma';
import DirectedGraph from 'graphology';
import forceAtlas2 from 'graphology-layout-forceatlas2';
import dagre from '@dagrejs/dagre';
import '@react-sigma/core/lib/style.css';
import type {
  WebGLGraphEdge,
  WebGLGraphLayout,
  WebGLGraphNode,
  WebGLGraphProps,
} from './WebGLGraph';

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
      style={{ height, width: '100%' }}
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
        styles: {
          nodes: [
            DEFAULT_STYLES.nodes,
            {
              color: { attribute: 'color', defaultValue: '#6366f1' },
              labelFont: 'Inter, system-ui, sans-serif',
              labelSize: 12,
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
        },
      }}
    >
      <GraphLoader nodes={nodes} edges={edges} onNodeClick={onNodeClick} layout={layout} />
    </SigmaContainer>
  );
}
