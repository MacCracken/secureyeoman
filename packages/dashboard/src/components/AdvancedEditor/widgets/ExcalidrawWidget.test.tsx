import { useLayoutEffect, useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { ExcalidrawWidget } from './ExcalidrawWidget';
import { useTheme, type ThemeId } from '../../../hooks/useTheme';

// ── Mocks ────────────────────────────────────────────────────────────

const mockUpdateScene = vi.fn();

const loaded = vi.hoisted(() => ({ assetPath: undefined as unknown }));

vi.mock('@excalidraw/excalidraw', () => ({
  Excalidraw: function MockExcalidraw(props: Record<string, unknown>) {
    // Store the API ref callback so tests can call updateScene
    const apiRef = props.excalidrawAPI as ((api: unknown) => void) | undefined;
    if (apiRef) {
      apiRef({ updateScene: mockUpdateScene, getSceneElements: () => [] });
    }
    // Like the real editor: reads initialData when it mounts, and reports a change each time it
    // renders.
    const [elements, setElements] = useState(
      (props.initialData as { elements: { id: string }[] } | undefined)?.elements ?? []
    );
    const onChange = props.onChange as (elements: unknown[], appState: unknown) => void;
    useLayoutEffect(() => {
      onChange(elements, {});
    });
    return (
      <div data-testid="excalidraw-editor" data-theme={String(props.theme)}>
        <span data-testid="drawn">{elements.map((e) => e.id).join(' ')}</span>
        <button
          onClick={() => {
            setElements((prev) => [...prev, { id: `stroke-${prev.length + 1}` }]);
          }}
        >
          Add stroke
        </button>
      </div>
    );
  },
}));

// The real one reads the path once, while it is loaded.
vi.mock('@excalidraw/excalidraw/index.css', () => {
  loaded.assetPath = window.EXCALIDRAW_ASSET_PATH;
  return {};
});

const mockSubscribe = vi.fn();
let mockLastMessage: unknown = null;

vi.mock('../../../hooks/useWebSocket', () => ({
  useWebSocket: () => ({
    connected: true,
    reconnecting: false,
    lastMessage: mockLastMessage,
    send: vi.fn(),
    subscribe: mockSubscribe,
    unsubscribe: vi.fn(),
  }),
}));

const mockListDocuments = vi.hoisted(() => vi.fn());
vi.mock('../../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../api/client')>()),
  listDocuments: mockListDocuments,
}));

beforeEach(() => {
  mockListDocuments.mockReset();
  mockListDocuments.mockResolvedValue({
    documents: [{ id: 'doc-1', title: 'Test', format: 'excalidraw' }],
    total: 1,
  });
  mockUpdateScene.mockReset();
  mockSubscribe.mockReset();
  mockLastMessage = null;
});

const SAMPLE_SCENE = JSON.stringify({
  type: 'excalidraw',
  version: 2,
  elements: [
    { type: 'rectangle', x: 10, y: 10, width: 100, height: 50, strokeColor: '#000' },
    { type: 'text', x: 20, y: 20, width: 80, height: 30, text: 'Hello', fontSize: 16 },
  ],
});

// ── Tests ─────────────────────────────────────────────────────────────

describe('ExcalidrawWidget', () => {
  it('renders editor in Draw mode by default', async () => {
    render(<ExcalidrawWidget />);
    expect(await screen.findByTestId('excalidraw-editor')).toBeInTheDocument();
    // Draw button should be active
    const drawBtn = screen.getByText('Draw');
    expect(drawBtn).toBeInTheDocument();
  });

  it('loads the stylesheet, and takes the fonts from our own origin', async () => {
    render(<ExcalidrawWidget />);
    await screen.findByTestId('excalidraw-editor');
    expect(loaded.assetPath).toBe('/excalidraw/');
  });

  it('follows theme switches while the canvas is open', async () => {
    let switchTheme: (theme: ThemeId) => void = () => {};
    function ThemeSwitcher() {
      switchTheme = useTheme().setTheme;
      return null;
    }
    render(
      <>
        <ThemeSwitcher />
        <ExcalidrawWidget />
      </>
    );
    const editor = await screen.findByTestId('excalidraw-editor');

    act(() => {
      switchTheme('github-light');
    });
    expect(editor).toHaveAttribute('data-theme', 'light');
    act(() => {
      switchTheme('nord');
    });
    expect(editor).toHaveAttribute('data-theme', 'dark');
  });

  it('toggles between Draw, JSON, and SVG modes', async () => {
    render(<ExcalidrawWidget sceneJson={SAMPLE_SCENE} />);

    // Start in Draw mode
    expect(await screen.findByTestId('excalidraw-editor')).toBeInTheDocument();

    // Switch to JSON
    fireEvent.click(screen.getByText('JSON'));
    expect(screen.getByRole('textbox')).toBeInTheDocument();

    // Switch to SVG
    fireEvent.click(screen.getByText('SVG'));
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByTestId('excalidraw-editor')).not.toBeInTheDocument();

    // Back to Draw
    fireEvent.click(screen.getByText('Draw'));
    expect(await screen.findByTestId('excalidraw-editor')).toBeInTheDocument();
  });

  it('calls onConfigChange on scene change (debounced)', async () => {
    vi.useFakeTimers();
    const onConfigChange = vi.fn();
    render(<ExcalidrawWidget onConfigChange={onConfigChange} />);

    // The mock Excalidraw calls excalidrawAPI immediately, so the API is set.
    // Simulate a scene change via the onChange that ExcalidrawEditorLazy passes through.
    // Since we mock the entire module, we need to verify the debounce via jsonText → onConfigChange.

    // Switch to JSON and edit
    fireEvent.click(screen.getByText('JSON'));
    const textarea = screen.getByRole('textbox');
    fireEvent.change(textarea, { target: { value: SAMPLE_SCENE } });
    expect(onConfigChange).toHaveBeenCalledWith(
      expect.objectContaining({ excalidrawSceneJson: SAMPLE_SCENE })
    );

    vi.useRealTimers();
  });

  it('offers neither to save to the knowledge base nor to load from it', async () => {
    render(<ExcalidrawWidget sceneJson={SAMPLE_SCENE} />);
    await screen.findByTestId('excalidraw-editor');
    expect(screen.queryByText('Save to KB')).not.toBeInTheDocument();
    expect(screen.queryByText('Auto')).not.toBeInTheDocument();
    expect(screen.queryByText('Load from KB...')).not.toBeInTheDocument();
    expect(mockListDocuments).not.toHaveBeenCalled();
  });

  it('WebSocket excalidraw message updates editor', async () => {
    const wsScene = { elements: [{ type: 'ellipse', x: 5, y: 5, width: 40, height: 40 }] };
    mockLastMessage = {
      type: 'update',
      channel: 'excalidraw',
      payload: { documentId: 'doc-2', scene: wsScene, source: 'api' },
      timestamp: Date.now(),
      sequence: 1,
    };

    render(<ExcalidrawWidget />);

    await vi.waitFor(() => {
      expect(mockUpdateScene).toHaveBeenCalledWith({
        elements: wsScene.elements,
      });
    });
  });

  it('shows error for invalid JSON in SVG mode', () => {
    render(<ExcalidrawWidget sceneJson="{invalid json}" />);
    // Switch to SVG
    fireEvent.click(screen.getByText('SVG'));
    expect(screen.getByText('Invalid scene JSON')).toBeInTheDocument();
  });

  it('subscribes to excalidraw WebSocket channel', () => {
    render(<ExcalidrawWidget />);
    expect(mockSubscribe).toHaveBeenCalledWith(['excalidraw']);
  });

  it('renders SVG when valid scene JSON is provided in SVG mode', () => {
    const { container } = render(<ExcalidrawWidget sceneJson={SAMPLE_SCENE} />);
    fireEvent.click(screen.getByText('SVG'));
    const svg = container.querySelector('svg');
    expect(svg).toBeInTheDocument();
  });

  it('keeps the drawing when the view is switched and back', async () => {
    const stored = vi.fn();
    render(<ExcalidrawWidget onConfigChange={stored} />);
    fireEvent.click(await screen.findByText('Add stroke'));

    fireEvent.click(screen.getByText('SVG'));
    fireEvent.click(screen.getByText('Draw'));
    expect(await screen.findByTestId('drawn')).toHaveTextContent('stroke-1');

    // The remounted editor reports its scene half a second later.
    await new Promise((r) => setTimeout(r, 600));
    fireEvent.click(screen.getByText('JSON'));
    expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toContain('stroke-1');
    const last = stored.mock.lastCall![0] as { excalidrawSceneJson: string };
    expect(last.excalidrawSceneJson).toContain('stroke-1');
  });

  it('draws what was edited as JSON', async () => {
    render(<ExcalidrawWidget />);
    fireEvent.click(await screen.findByText('Add stroke'));
    fireEvent.click(screen.getByText('JSON'));
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: '{"elements":[{"id":"typed"}]}' },
    });
    fireEvent.click(screen.getByText('Draw'));
    expect(await screen.findByTestId('drawn')).toHaveTextContent(/^typed$/);
  });

  it('stays in JSON mode, and says why, while the JSON is not valid', async () => {
    render(<ExcalidrawWidget />);
    fireEvent.click(await screen.findByText('JSON'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '{"elements":[' } });
    fireEvent.click(screen.getByText('Draw'));

    expect(screen.getByText('The JSON is not a valid scene')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('{"elements":[');
  });
});
