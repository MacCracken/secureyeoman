// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { EditorProps, OnMount } from '@monaco-editor/react';
import { useEffect } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { EditorPage } from './EditorPage';
import { createModelInfoResponse } from '../test/mocks';

vi.mock('./EntityWidget', () => ({ EntityWidget: () => null }));
vi.mock('../hooks/useInlineCompletion', () => ({
  useInlineCompletion: () => ({ bindEditor: vi.fn(), unbindEditor: vi.fn() }),
}));
/** The actions of the editor's context menu, by id. */
const menu: Record<string, () => void> = {};

vi.mock('./editor/CodeEditor', () => ({
  CodeEditor: ({ defaultValue, onChange, onMount }: EditorProps) => {
    useEffect(() => {
      const selected = {
        getSelection: () => ({
          startLineNumber: 2,
          endLineNumber: 3,
          getStartPosition: () => ({ lineNumber: 2, column: 1 }),
        }),
        getModel: () => ({ getValueInRange: () => 'def f():\n  pass' }),
        getScrolledVisiblePosition: () => ({ left: 0, top: 0, height: 18 }),
        getDomNode: () => null,
      };
      onMount?.(
        {
          updateOptions: () => {},
          getSelection: () => null,
          getValue: () => 'print(1)',
          addAction: ({ id, run }: { id: string; run: (editor: unknown) => void }) => {
            menu[id] = () => {
              run(selected);
            };
          },
        } as unknown as Parameters<OnMount>[0],
        { KeyMod: {}, KeyCode: {} } as Parameters<OnMount>[1]
      );
    });
    return (
      <textarea
        aria-label="Code"
        defaultValue={defaultValue}
        onChange={(e) => onChange?.(e.target.value, {} as never)}
      />
    );
  },
}));

const NOT_IMPLEMENTED = 'Running terminal commands is not implemented on this server yet';

/** Answers of the server, by method and path. Everything else is a 503. */
let answers: Record<string, () => Response>;
const fetchMock = vi.fn((url: string, init?: RequestInit) =>
  Promise.resolve(
    answers[`${init?.method ?? 'GET'} ${url.split('?')[0]}`]?.() ??
      Response.json({ error: 'Database not available' }, { status: 503 })
  )
);
const calls = (path: string) => fetchMock.mock.calls.filter(([url]) => url.startsWith(path));

function Location() {
  return <span data-testid="location">{useLocation().pathname}</span>;
}

function renderPage() {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={['/editor']}>
        <EditorPage />
        <Location />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  localStorage.clear();
  fetchMock.mockClear();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  answers = {
    'POST /api/v1/terminal/execute': () =>
      Response.json(
        { error: 'Not Implemented', message: NOT_IMPLEMENTED, statusCode: 501 },
        { status: 501 }
      ),
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('EditorPage on a server without a sandbox', () => {
  beforeEach(() => {
    localStorage.setItem('editor:showExplorer', 'true');
    answers['GET /api/v1/terminal/health'] = () =>
      Response.json({ status: 'unavailable', sandboxAvailable: false });
  });

  it('says so instead of offering a terminal, an explorer, git or Run', async () => {
    renderPage();
    const notice = 'Not available: this server has no sandbox to run commands in.';
    await waitFor(() => {
      expect(screen.getAllByText(notice)).toHaveLength(2);
    });
    expect(screen.queryByPlaceholderText('command...')).not.toBeInTheDocument();
    expect(screen.queryByText('Empty directory')).not.toBeInTheDocument();

    await userEvent.click(screen.getByText('Git', { selector: 'button' }));
    expect(screen.queryByText('No staged changes')).not.toBeInTheDocument();
    expect(screen.getAllByText(notice)).toHaveLength(2);

    await userEvent.type(screen.getByLabelText('Code'), 'print(1)');
    expect(screen.getByTitle(notice)).toBeDisabled();
  });
});

describe('EditorPage', () => {
  it('shows the reason a command failed and remembers nothing of it', async () => {
    renderPage();
    await userEvent.type(screen.getByPlaceholderText('command...'), 'ls{Enter}');
    expect(await screen.findByText(`Error: ${NOT_IMPLEMENTED}`)).toBeInTheDocument();
    expect(calls('/api/v1/brain/memories')).toEqual([]);
  });

  it('shows the reason when Run fails', async () => {
    renderPage();
    await userEvent.type(screen.getByLabelText('Code'), 'print(1)');
    await userEvent.click(screen.getByTitle('Run code in terminal (Ctrl+Enter)'));
    expect(await screen.findByRole('alert')).toHaveTextContent(NOT_IMPLEMENTED);
    const [, init] = calls('/api/v1/terminal/execute')[0];
    expect(JSON.parse(init!.body as string).command).toBe(
      "cat << 'FRIDAY_EOF' > '/tmp/untitled.ts' && npx ts-node '/tmp/untitled.ts'\nprint(1)\nFRIDAY_EOF"
    );
  });

  it('says so when the program that Run started fails', async () => {
    answers['POST /api/v1/terminal/execute'] = () =>
      Response.json({ output: '', error: 'SyntaxError: bad token', exitCode: 1, cwd: '/tmp' });
    renderPage();
    await userEvent.type(screen.getByLabelText('Code'), 'print(1)');
    await userEvent.click(screen.getByTitle('Run code in terminal (Ctrl+Enter)'));
    expect(await screen.findByRole('alert')).toHaveTextContent('SyntaxError: bad token');
  });

  it('says so when a command could not be saved to memory', async () => {
    answers['POST /api/v1/terminal/execute'] = () =>
      Response.json({ output: 'a.txt', error: '', exitCode: 0, cwd: '/tmp' });
    renderPage();
    await userEvent.type(screen.getByPlaceholderText('command...'), 'ls{Enter}');
    expect(await screen.findByText('a.txt')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The command was not saved to memory: Database not available'
    );
  });

  it('adds the selected code to the training data, for the file and personality shown', async () => {
    answers['GET /api/v1/soul/personalities'] = () =>
      Response.json({ personalities: [{ id: 'p1', name: 'FRIDAY', isDefault: true }] });
    renderPage();
    await screen.findByPlaceholderText('Message FRIDAY...');
    act(() => {
      menu['training.addAnnotation']();
    });
    await userEvent.click(screen.getByRole('button', { name: 'Instruction' }));
    await userEvent.type(screen.getByPlaceholderText('Optional note...'), 'terse');
    await userEvent.click(screen.getByRole('button', { name: 'Save Annotation' }));
    // A refusal keeps the note
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(screen.getByPlaceholderText('Optional note...')).toHaveValue('terse');

    answers['POST /api/v1/editor/annotations'] = () =>
      Response.json({ annotation: { id: 'a1' } }, { status: 201 });
    await userEvent.click(screen.getByRole('button', { name: 'Save Annotation' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    const [, init] = calls('/api/v1/editor/annotations')[1];
    expect(JSON.parse(init!.body as string)).toEqual({
      filePath: '/tmp/untitled.ts',
      startLine: 2,
      endLine: 3,
      selectedText: 'def f():\n  pass',
      label: 'instruction',
      note: 'terse',
      personalityId: 'p1',
    });
  });

  it('downloads the file on Ctrl+S and keeps the unsaved mark', async () => {
    let saved: Blob | undefined;
    let name = '';
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: (blob: Blob) => ((saved = blob), 'blob:file'),
      revokeObjectURL: () => {},
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      name = this.download;
    });
    renderPage();
    await userEvent.type(screen.getByLabelText('Code'), 'draft');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(name).toBe('untitled.ts');
    expect(await saved!.text()).toBe('draft');
    expect(screen.getByText('●')).toBeInTheDocument();
    click.mockRestore();
  });

  it('does not call code execution disabled when that is not known', async () => {
    renderPage();
    await userEvent.click(screen.getByText('Sessions', { selector: 'button' }));
    expect(await screen.findByText('Database not available')).toBeInTheDocument();
    expect(screen.queryByText('Code Execution Not Enabled')).not.toBeInTheDocument();
  });

  it('obeys the keys that the settings list for the terminal and the command palette', async () => {
    localStorage.setItem('editor:keybindings', '{"command-palette":"Ctrl+P"}');
    renderPage();
    await userEvent.click(screen.getByText('Git', { selector: 'button' }));
    expect(screen.queryByPlaceholderText('command...')).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: '`', ctrlKey: true });
    expect(screen.getByPlaceholderText('command...')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.queryByPlaceholderText(/Type a command/)).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'p', ctrlKey: true });
    expect(screen.getByPlaceholderText(/Type a command/)).toBeInTheDocument();
  });

  it('asks before a key or the command palette leaves the editor with unsaved text', async () => {
    localStorage.setItem('editor:keybindings', '{"go-dashboard":"Ctrl+D"}');
    renderPage();
    await userEvent.type(screen.getByLabelText('Code'), 'draft');
    fireEvent.keyDown(window, { key: 'd', ctrlKey: true });
    expect(screen.getByText('Leave the editor?')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Leave the editor?')).not.toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/editor$/);

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    await userEvent.type(screen.getByPlaceholderText(/Type a command/), 'Go to Security{Enter}');
    expect(screen.getByText('Leave the editor?')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Leave' }));
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/security$/);
  });

  it('goes to the dashboard at once when nothing is unsaved', () => {
    localStorage.setItem('editor:keybindings', '{"go-dashboard":"Ctrl+D"}');
    renderPage();
    fireEvent.keyDown(window, { key: 'd', ctrlKey: true });
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/$/);
  });

  it('opens no collaboration socket, which the server refuses for files', async () => {
    const WebSocketMock = vi.fn();
    vi.stubGlobal('WebSocket', WebSocketMock);
    renderPage();
    await userEvent.type(screen.getByLabelText('Code'), 'x');
    expect(WebSocketMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('collab-presence')).not.toBeInTheDocument();
  });

  it('shows the model of the personality without making it the default of everybody', async () => {
    answers['GET /api/v1/soul/personalities'] = () =>
      Response.json({
        personalities: [
          {
            id: 'p1',
            name: 'FRIDAY',
            isDefault: true,
            defaultModel: { provider: 'openai', model: 'gpt-4o' },
          },
        ],
      });
    renderPage();
    answers['GET /api/v1/model/info'] = () => Response.json(createModelInfoResponse());
    await userEvent.click(await screen.findByText('gpt-4o'));
    expect(await screen.findByText(/FRIDAY has a model of its own/)).toHaveTextContent(
      'answers with openai/gpt-4o, whatever is chosen here'
    );
    expect(calls('/api/v1/model/switch')).toEqual([]);
  });

  it('chats without memory when the switch is off', async () => {
    renderPage();
    await userEvent.click(screen.getByTitle('Memory on — commands saved across sessions'));
    await userEvent.type(screen.getByPlaceholderText('Message assistant...'), 'hi{Enter}');
    await waitFor(() => {
      expect(calls('/api/v1/chat/stream')).toHaveLength(1);
    });
    const [, init] = calls('/api/v1/chat/stream')[0];
    expect(JSON.parse(init!.body as string)).toMatchObject({ message: 'hi', memoryEnabled: false });
  });
});
