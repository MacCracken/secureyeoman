// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEffect, useLayoutEffect } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { EditorPage } from './EditorPage';

/** As much of Monaco as the page uses. `type` is the user; `text` is what the editor holds. */
const { fakeMonaco, editors, keys } = vi.hoisted(() => {
  const disposable = () => ({ dispose: () => {} });

  class FakeEditor {
    listeners = new Set<() => void>();
    constructor(
      public el: HTMLElement,
      private model: { text: string }
    ) {}
    get text() {
      return this.model.text;
    }
    type(text: string) {
      this.set(this.text + text);
    }
    set(text: string) {
      this.model.text = text;
      for (const listener of this.listeners) listener();
    }
    getValue = () => this.text;
    getModel = () => this.model;
    getOption = () => false;
    executeEdits = (_source: string, [edit]: { text: string }[]) => {
      this.set(edit.text);
    };
    onDidChangeModelContent = (listener: () => void) => {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    };
    addAction = disposable;
    pushUndoStop = () => {};
    updateOptions = () => {};
    restoreViewState = () => {};
    dispose = () => {};
  }

  const editors: FakeEditor[] = [];
  const fakeMonaco = {
    Uri: { parse: (path: string) => path },
    KeyMod: { CtrlCmd: 0, Shift: 0 },
    KeyCode: { KeyT: 0 },
    languages: { registerInlineCompletionsProvider: disposable },
    editor: {
      EditorOption: { readOnly: 0 },
      create: (el: HTMLElement, { model }: { model: { text: string } }) => {
        const editor = new FakeEditor(el, model);
        editors.push(editor);
        return editor;
      },
      createModel: (text: string) => ({
        text,
        onDidChangeContent: disposable,
        getFullModelRange: () => null,
        getValue: () => text,
        dispose: () => {},
      }),
      getModel: () => null,
      setModelLanguage: () => {},
      setTheme: () => {},
      onDidChangeMarkers: disposable,
    },
  };
  /** Keys that are pressed while React is at work: before and after the effects of a render. */
  const keys: { beforeEffects?: string; afterEffects?: string } = {};
  return { fakeMonaco, editors, keys };
});

vi.mock('monaco-editor', () => fakeMonaco);
vi.mock('./EntityWidget', () => ({
  // The last part of the page, so its effects run after those of the editor
  EntityWidget: () => {
    const press = (when: keyof typeof keys) => {
      const key = keys[when];
      keys[when] = undefined;
      if (key) editors[0].type(key);
    };
    useLayoutEffect(() => {
      press('beforeEffects');
    });
    useEffect(() => {
      press('afterEffects');
    });
    return null;
  },
}));

describe('EditorPage with Monaco', () => {
  beforeEach(() => {
    localStorage.clear();
    editors.length = 0;
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json({ error: 'no server' }, { status: 503 })))
    );
    vi.stubGlobal(
      'WebSocket',
      class {
        close() {}
      }
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function openEditor() {
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter>
          <EditorPage />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await waitFor(() => {
      expect(editors).toHaveLength(1);
    });
  }

  it('shows an editor without loading a script from elsewhere', async () => {
    await openEditor();
    expect(editors[0].el).toBeInTheDocument();
    expect([...document.scripts].map((script) => script.src)).toEqual([]);
  });

  it('keeps keys that are pressed while the page still renders the one before', async () => {
    await openEditor();
    act(() => {
      Object.assign(keys, { beforeEffects: 'b', afterEffects: 'c' });
      editors[0].type('a');
    });
    expect(keys).toEqual({});
    expect(editors[0].text).toBe('abc');
  });

  it('gives every tab its own editor, with the text that was typed in the tab', async () => {
    await openEditor();
    act(() => {
      editors[0].type('first');
    });
    await userEvent.click(await screen.findByTitle('New file'));
    await waitFor(() => {
      expect(editors).toHaveLength(2);
    });
    expect(editors[1].text).toBe('');
    await userEvent.click(screen.getAllByTitle('Double-click to rename')[0]);
    await waitFor(() => {
      expect(editors).toHaveLength(3);
    });
    expect(editors[2].text).toBe('first');
  });
});
