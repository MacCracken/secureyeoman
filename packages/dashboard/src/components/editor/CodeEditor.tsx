import { lazy, Suspense } from 'react';
import type { EditorProps } from '@monaco-editor/react';

const Monaco = lazy(() => import('./monaco'));

/**
 * A code editor. Give it `defaultValue`, not `value`, where the user types: Monaco holds the
 * text, and a `value` that arrives a render later takes away what was typed in the meantime.
 */
export function CodeEditor(props: EditorProps) {
  return (
    <Suspense
      fallback={
        <div className="h-full flex items-center justify-center text-sm text-muted-foreground">
          Loading editor…
        </div>
      }
    >
      <Monaco {...props} />
    </Suspense>
  );
}
