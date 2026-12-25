import { useLayoutEffect, useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AdvancedEditorPage } from './AdvancedEditorPage';
import { CANVAS_STORAGE_KEY, loadCanvasLayout, saveNamedLayout } from './canvas-layout';
import type { CanvasWidgetData } from './CanvasWidget';
import { mockReactFlowLayout } from '../../test/react-flow';

vi.mock('@excalidraw/excalidraw/index.css', () => ({}));
vi.mock('@excalidraw/excalidraw', () => ({
  Excalidraw: ({
    initialData,
    onChange,
  }: {
    initialData?: { elements: { id: string }[] };
    onChange: (elements: unknown[], appState: unknown) => void;
  }) => {
    const [elements, setElements] = useState(initialData?.elements ?? []);
    // Like the real one: reports a change each time it renders.
    useLayoutEffect(() => {
      onChange(elements, {});
    });
    return (
      <div
        data-testid="drawing"
        onClick={() => {
          setElements([{ id: 'stroke' }]);
        }}
      >
        {elements.map((e) => e.id).join(' ')}
      </div>
    );
  },
}));

/** Answers by path; anything else is a 404. */
let answers: Record<string, unknown>;

function storeLayout(...widgets: Partial<CanvasWidgetData>[]) {
  localStorage.setItem(
    CANVAS_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      viewport: { x: 0, y: 0, zoom: 1 },
      nodes: widgets.map((data, i) => ({
        id: `n${i}`,
        type: 'canvasWidget',
        position: { x: i * 600, y: 0 },
        style: { width: 560, height: 380 },
        data: { minimized: false, config: {}, ...data },
      })),
    })
  );
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AdvancedEditorPage />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

// fireEvent instead of userEvent: React Flow's drag handler needs a `view` on mouse events, which
// user-event does not set.
function run(command: string) {
  const input = screen.getByPlaceholderText('Enter command...');
  fireEvent.change(input, { target: { value: command } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

beforeEach(() => {
  localStorage.clear();
  mockReactFlowLayout();
  answers = {};
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string) => {
      const path = input.replace('/api/v1', '').split('?')[0];
      return Promise.resolve(
        path in answers
          ? Response.json(answers[path])
          : Response.json({ message: 'not found' }, { status: 404 })
      );
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('AdvancedEditorPage', () => {
  it('opens a stored terminal when the server has no tech stack to report', async () => {
    answers['/terminal/tech-stack'] = { detected: [], message: 'Tech stack detection unavailable' };
    storeLayout({ widgetType: 'terminal', title: 'Terminal' });
    renderPage();

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining('/terminal/tech-stack'),
        expect.anything()
      );
    });
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(screen.getByPlaceholderText('Enter command...')).toBeInTheDocument();
  });

  it('keeps the canvas when one widget fails to render', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // A frozen output needs a string to print.
    storeLayout(
      {
        widgetType: 'frozen-output',
        title: 'Broken',
        config: {
          frozenContent: { command: 'ls', output: {} as string, exitCode: 0, timestamp: '' },
        },
      },
      { widgetType: 'terminal', title: 'Terminal' }
    );
    renderPage();

    expect(await screen.findByText('Broken failed')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Enter command...')).toBeInTheDocument();
  });

  it('closes a restored widget and stores the canvas without it', async () => {
    storeLayout(
      { widgetType: 'terminal', title: 'Terminal' },
      { widgetType: 'frozen-output', title: 'Old output' }
    );
    renderPage();

    fireEvent.click(screen.getAllByTitle('Close')[1]);
    expect(screen.queryByText('Old output')).not.toBeInTheDocument();
    await waitFor(
      () => {
        expect(loadCanvasLayout().nodes.map((n) => n.data.title)).toEqual(['Terminal']);
      },
      { timeout: 3000 }
    );
  });

  it('pins the output of a terminal that came from a preset', async () => {
    answers['/terminal/execute'] = { output: 'README.md', error: '', exitCode: 0, cwd: '.' };
    renderPage();
    fireEvent.click(screen.getByText('Layouts'));
    fireEvent.click(screen.getByText('Dev'));

    run('ls');
    fireEvent.click(await screen.findByText('Pin Output'));
    expect(await screen.findByText('Output: ls')).toBeInTheDocument();
  });

  it('stores what is changed inside a restored widget, also when the page is left at once', () => {
    storeLayout({ widgetType: 'mission-card', title: 'Card' });
    const page = renderPage();

    fireEvent.change(screen.getByRole('combobox', { hidden: true }), {
      target: { value: 'kpi-bar' },
    });
    page.unmount();
    expect(loadCanvasLayout().nodes[0].data.config).toMatchObject({ missionCardId: 'kpi-bar' });
  });

  it('keeps the content of a widget that is minimised or shown fullscreen', async () => {
    answers['/terminal/execute'] = { output: 'README.md', error: '', exitCode: 0, cwd: '.' };
    storeLayout({ widgetType: 'terminal', title: 'Terminal' });
    renderPage();
    run('ls');
    expect(await screen.findByText('README.md')).toBeInTheDocument();

    fireEvent.click(screen.getByTitle('Minimize'));
    expect(screen.getByText('README.md')).not.toBeVisible();
    fireEvent.click(screen.getByTitle('Expand'));
    expect(screen.getByText('README.md')).toBeInTheDocument();

    fireEvent.click(screen.getByTitle('Fullscreen'));
    const dialog = screen.getByRole('dialog', { name: /Terminal/ });
    expect(within(dialog).getByText('README.md')).toBeVisible();
    fireEvent.click(within(dialog).getByTitle('Fullscreen'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('README.md')).toBeInTheDocument();
  });

  it('stores a drawing while the page stays open', async () => {
    storeLayout({ widgetType: 'excalidraw', title: 'Sketch' });
    renderPage();
    fireEvent.click(await screen.findByTestId('drawing'));
    await waitFor(
      () => {
        expect(loadCanvasLayout().nodes[0].data.config.excalidrawSceneJson).toContain('stroke');
      },
      { timeout: 4000 }
    );
  });

  it('shows and keeps the content of a layout that is loaded over its later state', async () => {
    storeLayout({
      widgetType: 'excalidraw',
      title: 'Sketch',
      config: { excalidrawSceneJson: '{"elements":[{"id":"saved"}]}' },
    });
    saveNamedLayout('Mine', loadCanvasLayout());
    renderPage();
    fireEvent.click(await screen.findByText('saved'));
    expect(screen.getByTestId('drawing')).toHaveTextContent('stroke');

    fireEvent.click(screen.getByText('Layouts'));
    fireEvent.click(screen.getByText('Mine'));
    expect(await screen.findByText('saved')).toBeInTheDocument();
    // Long enough for the widget to report its drawing and the page to store it
    await act(() => new Promise((r) => setTimeout(r, 1800)));
    expect(loadCanvasLayout().nodes[0].data.config.excalidrawSceneJson).toContain('saved');
  });

  it('moves a widget with the arrow keys, but not when they are pressed inside it', async () => {
    storeLayout({ widgetType: 'excalidraw', title: 'Sketch' });
    renderPage();
    const drawing = await screen.findByTestId('drawing');
    const node = drawing.closest<HTMLElement>('.react-flow__node')!;
    fireEvent.keyDown(node, { key: 'Enter' });
    expect(node).toHaveClass('selected');
    const place = node.style.transform;

    fireEvent.keyDown(drawing, { key: 'ArrowRight' });
    expect(node.style.transform).toBe(place);
    fireEvent.keyDown(node, { key: 'ArrowRight' });
    expect(node.style.transform).not.toBe(place);
  });
});
