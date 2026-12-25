import { memo, useCallback, useContext, useState } from 'react';
import { createPortal } from 'react-dom';
import { NodeResizer, type Node, type NodeProps } from '@xyflow/react';
import {
  Terminal,
  Code2,
  Pin,
  Globe2,
  Brain,
  Columns,
  GitBranch,
  GitMerge,
  Activity,
  LayoutDashboard,
  MessageSquare,
  PenTool,
  CandlestickChart as CandlestickIcon,
  ShieldCheck,
  GraduationCap,
  SlidersHorizontal,
  Layers,
  RefreshCcw,
  ShieldAlert,
  DollarSign,
  X,
  Minus,
  Maximize2,
} from 'lucide-react';
import type { CanvasWidgetType } from './canvas-registry';
import { CanvasActionsContext } from './canvas-actions';
import { TerminalWidget } from './widgets/TerminalWidget';
import { EditorWidget } from './widgets/EditorWidget';
import { FrozenOutputWidget } from './widgets/FrozenOutputWidget';
import { AgentWorldNode } from './widgets/AgentWorldNode';
import { TrainingLiveNode } from './widgets/TrainingLiveNode';
import { TaskKanbanWidget } from './widgets/TaskKanbanWidget';
import { GitPanelWidget } from './widgets/GitPanelWidget';
import { PipelineWidget } from './widgets/PipelineWidget';
import { CicdMonitorWidget } from './widgets/CicdMonitorWidget';
import { MissionCardNode } from './widgets/MissionCardNode';
import { ChatWidget } from './widgets/ChatWidget';
import { ExcalidrawWidget } from './widgets/ExcalidrawWidget';
import { TradingDashboardWidget } from '../finance/TradingDashboardWidget';
import { TerminalGated } from '../editor/TerminalGated';
import { EntityWidget } from '../EntityWidget';
import { ErrorBoundary } from '../common/ErrorBoundary';

export interface CanvasWidgetConfig {
  worktreeId?: string;
  filePath?: string;
  workflowRunId?: string;
  provider?: string;
  missionCardId?: string;
  frozenContent?: {
    command: string;
    output: string;
    exitCode: number;
    timestamp: string;
  };
  excalidrawSceneJson?: string;
  excalidrawDocumentId?: string;
}

export interface CanvasWidgetData {
  widgetType: CanvasWidgetType;
  title: string;
  minimized: boolean;
  config: CanvasWidgetConfig;
}

// React Flow requires node data to be a Record<string, unknown>. An interface has no implicit
// index signature, but a mapped copy of it does.
export type CanvasNode = Node<Pick<CanvasWidgetData, keyof CanvasWidgetData>>;

const WIDGET_ICONS: Record<CanvasWidgetType, React.ReactNode> = {
  terminal: <Terminal className="w-3.5 h-3.5" />,
  editor: <Code2 className="w-3.5 h-3.5" />,
  'frozen-output': <Pin className="w-3.5 h-3.5" />,
  'agent-world': <Globe2 className="w-3.5 h-3.5" />,
  'the-entity': <Brain className="w-3.5 h-3.5" />,
  'training-live': <Brain className="w-3.5 h-3.5" />,
  'task-kanban': <Columns className="w-3.5 h-3.5" />,
  'git-panel': <GitBranch className="w-3.5 h-3.5" />,
  pipeline: <GitMerge className="w-3.5 h-3.5" />,
  'cicd-monitor': <Activity className="w-3.5 h-3.5" />,
  'mission-card': <LayoutDashboard className="w-3.5 h-3.5" />,
  chat: <MessageSquare className="w-3.5 h-3.5" />,
  excalidraw: <PenTool className="w-3.5 h-3.5" />,
  'trading-dashboard': <CandlestickIcon className="w-3.5 h-3.5" />,
  'tee-status': <ShieldCheck className="w-3.5 h-3.5" />,
  'advanced-training': <GraduationCap className="w-3.5 h-3.5" />,
  'hyperparam-search': <SlidersHorizontal className="w-3.5 h-3.5" />,
  'batch-inference': <Layers className="w-3.5 h-3.5" />,
  'continual-learning': <RefreshCcw className="w-3.5 h-3.5" />,
  'dlp-overview': <ShieldAlert className="w-3.5 h-3.5" />,
  'cost-optimizer': <DollarSign className="w-3.5 h-3.5" />,
};

function WidgetContent({ data, nodeId }: { data: CanvasWidgetData; nodeId: string }) {
  const { widgetType, config } = data;
  const actions = useContext(CanvasActionsContext);

  const onFreezeOutput = (cmd: string, out: string, code: number) => {
    actions.onFreezeOutput(nodeId, cmd, out, code);
  };

  const onConfigChange = (cfg: CanvasWidgetConfig) => {
    actions.onConfigChange(nodeId, cfg);
  };

  switch (widgetType) {
    case 'terminal':
      return (
        <TerminalGated>
          <TerminalWidget worktreeId={config.worktreeId} onFreezeOutput={onFreezeOutput} />
        </TerminalGated>
      );
    case 'editor':
      return (
        <EditorWidget
          filePath={config.filePath}
          onConfigChange={(fp) => {
            onConfigChange({ ...config, filePath: fp });
          }}
        />
      );
    case 'frozen-output':
      return <FrozenOutputWidget content={config.frozenContent} />;
    case 'agent-world':
      return <AgentWorldNode />;
    case 'the-entity':
      return <EntityWidget state="thinking" height={280} showLabel />;
    case 'training-live':
      return <TrainingLiveNode />;
    case 'task-kanban':
      return <TaskKanbanWidget />;
    case 'git-panel':
      return (
        <TerminalGated>
          <GitPanelWidget worktreeId={config.worktreeId} />
        </TerminalGated>
      );
    case 'pipeline':
      return (
        <PipelineWidget
          workflowRunId={config.workflowRunId}
          onConfigChange={(id) => {
            onConfigChange({ ...config, workflowRunId: id });
          }}
        />
      );
    case 'cicd-monitor':
      return <CicdMonitorWidget provider={config.provider} />;
    case 'mission-card':
      return (
        <MissionCardNode
          cardId={config.missionCardId}
          onConfigChange={(cfg) => {
            onConfigChange({ ...config, ...cfg });
          }}
        />
      );
    case 'chat':
      return <ChatWidget />;
    case 'excalidraw':
      return (
        <ExcalidrawWidget
          sceneJson={config.excalidrawSceneJson}
          documentId={config.excalidrawDocumentId}
          nodeId={nodeId}
          onConfigChange={(cfg) => {
            onConfigChange({ ...config, ...cfg });
          }}
        />
      );
    case 'trading-dashboard':
      return (
        <TradingDashboardWidget
          nodeId={nodeId}
          onConfigChange={(cfg) => {
            onConfigChange({ ...config, ...cfg });
          }}
        />
      );
    case 'tee-status':
      return <div className="p-4 text-muted-foreground text-sm">TEE Status</div>;
    case 'advanced-training':
      return <div className="p-4 text-muted-foreground text-sm">Advanced Training</div>;
    case 'hyperparam-search':
      return <div className="p-4 text-muted-foreground text-sm">Hyperparam Search</div>;
    case 'batch-inference':
      return <div className="p-4 text-muted-foreground text-sm">Batch Inference</div>;
    case 'continual-learning':
      return <div className="p-4 text-muted-foreground text-sm">Continual Learning</div>;
    case 'dlp-overview':
      return <div className="p-4 text-muted-foreground text-sm">DLP Overview</div>;
    case 'cost-optimizer':
      return <div className="p-4 text-muted-foreground text-sm">Cost Optimizer</div>;
    default:
      return <div className="p-4 text-muted-foreground text-sm">Unknown widget type</div>;
  }
}

export const CanvasWidget = memo(function CanvasWidget({
  id,
  data,
  selected,
}: NodeProps<CanvasNode>) {
  const { onClose } = useContext(CanvasActionsContext);
  const [minimized, setMinimized] = useState(data.minimized ?? false);
  const [fullscreen, setFullscreen] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleInput, setTitleInput] = useState(data.title);

  // The content is rendered into an element of its own, and that element is moved between the
  // node and the fullscreen dialog. Rendering it in two places would remount it, and the widgets
  // keep their text, scrollback and messages in local state.
  const [contentEl] = useState(() => {
    const el = document.createElement('div');
    // nokey: React Flow leaves keys alone that are pressed in here. It recognises text fields by
    // itself, but not a drawing: an arrow key that moves a shape would move the widget as well.
    el.className = 'h-full nokey';
    return el;
  });
  const contentSlot = useCallback(
    (slot: HTMLDivElement | null) => {
      slot?.appendChild(contentEl);
    },
    [contentEl]
  );

  const handleClose = useCallback(() => {
    onClose(id);
  }, [id, onClose]);

  const handleMinimize = useCallback(() => {
    setMinimized((v) => !v);
  }, []);

  const handleFullscreen = useCallback(() => {
    setFullscreen((v) => !v);
  }, []);

  const titleBar = (
    <div
      className="flex items-center gap-1.5 px-2 py-1.5 bg-muted/60 border-b select-none cursor-grab active:cursor-grabbing"
      onDoubleClick={handleFullscreen}
    >
      <span className="text-muted-foreground">{WIDGET_ICONS[data.widgetType]}</span>
      {editingTitle ? (
        <input
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          className="flex-1 text-xs font-medium bg-transparent border-b border-primary outline-hidden min-w-0"
          value={titleInput}
          onChange={(e) => {
            setTitleInput(e.target.value);
          }}
          onBlur={() => {
            setEditingTitle(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') setEditingTitle(false);
          }}
        />
      ) : (
        <span
          className="flex-1 text-xs font-medium truncate"
          onDoubleClick={(e) => {
            e.stopPropagation();
            setEditingTitle(true);
          }}
        >
          {titleInput}
        </span>
      )}
      <button
        onClick={handleMinimize}
        className="p-0.5 rounded-sm hover:bg-muted text-muted-foreground hover:text-foreground"
        title={minimized ? 'Expand' : 'Minimize'}
      >
        <Minus className="w-3 h-3" />
      </button>
      <button
        onClick={handleFullscreen}
        className="p-0.5 rounded-sm hover:bg-muted text-muted-foreground hover:text-foreground"
        title="Fullscreen"
      >
        <Maximize2 className="w-3 h-3" />
      </button>
      <button
        onClick={handleClose}
        className="p-0.5 rounded-sm hover:bg-destructive/20 text-muted-foreground hover:text-destructive"
        title="Close"
      >
        <X className="w-3 h-3" />
      </button>
    </div>
  );

  return (
    <>
      <NodeResizer
        color="var(--color-primary, #6366f1)"
        isVisible={selected}
        minWidth={240}
        minHeight={minimized ? 36 : 160}
      />
      <div
        className="bg-card border rounded-lg shadow-md flex flex-col overflow-hidden"
        style={{ width: '100%', height: '100%', minWidth: 240 }}
      >
        {!fullscreen && (
          <>
            {titleBar}
            <div ref={contentSlot} className="flex-1 overflow-auto" hidden={minimized} />
          </>
        )}
      </div>
      {fullscreen &&
        // Outside the canvas: a transformed ancestor would confine position: fixed to the node.
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`${titleInput} — fullscreen`}
            className="fixed inset-0 z-9999 bg-background flex flex-col"
          >
            {titleBar}
            <div ref={contentSlot} className="flex-1 overflow-auto" />
          </div>,
          document.body
        )}
      {createPortal(
        // One failing widget must not take down the canvas: the layout is stored, so it would
        // fail again on every visit and could not be removed.
        <ErrorBoundary fallbackTitle={`${data.title} failed`}>
          <WidgetContent data={data} nodeId={id} />
        </ErrorBoundary>,
        contentEl
      )}
    </>
  );
});
