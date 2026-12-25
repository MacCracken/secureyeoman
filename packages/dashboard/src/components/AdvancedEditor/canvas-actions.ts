import { createContext } from 'react';
import type { CanvasWidgetConfig } from './CanvasWidget';

/**
 * What a widget can ask of its canvas. Not part of the node data: that is stored as JSON, which
 * drops functions, so a restored widget would have none.
 */
export interface CanvasActions {
  onClose: (nodeId: string) => void;
  onFreezeOutput: (nodeId: string, command: string, output: string, exitCode: number) => void;
  onConfigChange: (nodeId: string, config: CanvasWidgetConfig) => void;
}

const noop = () => undefined;

export const CanvasActionsContext = createContext<CanvasActions>({
  onClose: noop,
  onFreezeOutput: noop,
  onConfigChange: noop,
});
