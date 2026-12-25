// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { EditorProps } from '@monaco-editor/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { EditorPage } from './EditorPage';

vi.mock('./editor/CodeEditor', () => ({
  CodeEditor: ({ value, defaultValue, onChange }: EditorProps) => (
    <textarea
      aria-label="Code"
      {...(value === undefined ? { defaultValue } : { value })}
      onChange={(e) => {
        onChange!(e.target.value, {} as never);
      }}
    />
  ),
}));

vi.mock('./EntityWidget', () => ({ EntityWidget: () => null }));

vi.mock('./AgentWorldWidget', () => ({
  AgentWorldWidget: ({ onAgentClick }: { onAgentClick: (id: string) => void }) => (
    <button
      onClick={() => {
        onAgentClick('p1');
      }}
    >
      Agent p1
    </button>
  ),
}));

function Elsewhere() {
  return <p>At {useLocation().pathname}</p>;
}

function renderPage() {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={['/editor']}>
        <Routes>
          <Route path="/editor" element={<EditorPage />} />
          <Route path="*" element={<Elsewhere />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const code = () => screen.getByLabelText('Code');

describe('EditorPage tabs', () => {
  beforeEach(() => {
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json({ error: 'no server' }, { status: 503 })))
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const newTab = () => userEvent.click(screen.getByTitle('New file'));
  const tabs = () => screen.getAllByTitle('Double-click to rename');
  const closeTab = (index: number) =>
    userEvent.click(within(tabs()[index].parentElement!).getByRole('button'));

  it('keeps what is typed after the first tab was closed', async () => {
    renderPage();
    await newTab();
    await userEvent.click(tabs()[0]);
    await closeTab(0);
    await userEvent.type(code(), 'kept');
    await newTab();
    expect(code()).toHaveValue('');
    await userEvent.click(tabs()[0]);
    expect(code()).toHaveValue('kept');
  });

  it('keeps what is typed after the only tab was closed', async () => {
    renderPage();
    await closeTab(0);
    await userEvent.type(code(), 'kept');
    await newTab();
    await userEvent.click(tabs()[0]);
    expect(code()).toHaveValue('kept');
  });

  it('opens the personality of an agent, but asks first when that loses changes', async () => {
    localStorage.setItem('editor:showWorld', 'true');
    renderPage();
    await userEvent.type(code(), 'draft');
    await userEvent.click(screen.getByText('Agent p1'));
    expect(screen.getByText('Leave the editor?')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Cancel'));
    expect(code()).toHaveValue('draft');

    await userEvent.click(screen.getByText('Agent p1'));
    await userEvent.click(screen.getByText('Leave'));
    expect(await screen.findByText('At /personality/p1/edit')).toBeInTheDocument();
  });

  it('obeys a shortcut as soon as it was changed', async () => {
    renderPage();
    await userEvent.click(screen.getByTitle(/keyboard shortcuts/i));
    await userEvent.click(screen.getByTestId('edit-new-file'));
    fireEvent.keyDown(screen.getByTestId('keycapture-new-file'), { key: 'j', ctrlKey: true });
    await userEvent.click(screen.getByText('Save'));
    await userEvent.click(screen.getByLabelText('Close'));

    fireEvent.keyDown(window, { key: 'N', ctrlKey: true, shiftKey: true });
    expect(tabs()).toHaveLength(1);
    fireEvent.keyDown(window, { key: 'j', ctrlKey: true });
    expect(tabs()).toHaveLength(2);
  });
});
