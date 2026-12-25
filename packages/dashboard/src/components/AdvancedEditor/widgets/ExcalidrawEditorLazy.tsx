/**
 * Lazy-loaded Excalidraw editor wrapper.
 *
 * Code-splits the ~2MB Excalidraw bundle and its stylesheet so they are only loaded when
 * the widget is first rendered in Draw mode.
 */

import { lazy, Suspense, useCallback } from 'react';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';

declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH?: string;
  }
}

const ExcalidrawComponent = lazy(async () => {
  // Where the drawing fonts are (see excalidrawFonts in vite.config.ts). Without it Excalidraw
  // asks a public CDN for them.
  window.EXCALIDRAW_ASSET_PATH = '/excalidraw/';
  const [mod] = await Promise.all([
    import('@excalidraw/excalidraw'),
    import('@excalidraw/excalidraw/index.css'),
  ]);
  return { default: mod.Excalidraw };
});

export interface ExcalidrawEditorLazyProps {
  initialData?: {
    elements?: readonly Record<string, unknown>[];
    appState?: Record<string, unknown>;
  };
  onChange?: (
    elements: readonly Record<string, unknown>[],
    appState: Record<string, unknown>
  ) => void;
  theme?: 'light' | 'dark';
  excalidrawAPI?: (api: ExcalidrawImperativeAPI) => void;
}

export function ExcalidrawEditorLazy({
  initialData,
  onChange,
  theme,
  excalidrawAPI,
}: ExcalidrawEditorLazyProps) {
  const handleChange = useCallback(
    (elements: readonly Record<string, unknown>[], appState: Record<string, unknown>) => {
      onChange?.(elements, appState);
    },
    [onChange]
  );

  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center h-full text-xs text-muted-foreground">
          Loading editor...
        </div>
      }
    >
      <ExcalidrawComponent
        initialData={initialData as never}
        onChange={handleChange as never}
        theme={theme}
        excalidrawAPI={excalidrawAPI}
      />
    </Suspense>
  );
}
