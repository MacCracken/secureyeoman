import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, Link } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { WorkflowBuilder } from './WorkflowBuilder';
import { mockReactFlowLayout } from '../test/react-flow';
import type { WorkflowDefinition, WorkflowStep } from '../api/client';

const step = (id: string, extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  id,
  type: 'agent',
  name: `Step ${id}`,
  config: {},
  dependsOn: [],
  onError: 'fail',
  ...extra,
});

const definition = (steps: WorkflowStep[], edges: WorkflowDefinition['edges'] = []) =>
  ({
    id: 'wf1',
    name: 'Demo',
    steps,
    edges,
    triggers: [],
    isEnabled: true,
    version: 1,
    createdBy: 'system',
    createdAt: 0,
    updatedAt: 0,
  }) satisfies WorkflowDefinition;

/** What the server has stored; PUT merges into it, like the route does. */
let stored: WorkflowDefinition;
let rolledBackTo: WorkflowDefinition | null;
let failGet: boolean;
let gets: number;

const server = vi.fn((url: string, init: RequestInit = {}) => {
  const method = init.method ?? 'GET';
  const path = url.replace('/api/v1', '').split('?')[0];
  if (path === '/workflows/wf1' && method === 'GET') {
    gets++;
    return failGet
      ? Response.json({ message: 'database down' }, { status: 503 })
      : Response.json({ definition: stored });
  }
  if (path === '/workflows/wf1' && method === 'PUT') {
    stored = { ...stored, ...(JSON.parse(init.body as string) as Partial<WorkflowDefinition>) };
    return Response.json({ definition: stored });
  }
  if (path === '/workflows/wf1/versions') {
    const version = { id: 'v1', workflowId: 'wf1', versionTag: null, snapshot: {} };
    return Response.json({
      versions: [{ ...version, diffSummary: null, changedFields: [], author: 'x', createdAt: 0 }],
      total: 1,
    });
  }
  if (path === '/workflows/wf1/drift') {
    return Response.json({ lastTaggedVersion: null, uncommittedChanges: 0, changedFields: [] });
  }
  if (path === '/workflows/wf1/versions/v1/rollback') {
    stored = rolledBackTo!;
    return Response.json({ id: 'v2' });
  }
  return Response.json({ message: `no stub for ${method} ${path}` }, { status: 404 });
});

function renderBuilder(staleTime = 30_000) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/workflows/wf1/builder']}>
        <Link to="/elsewhere">leave</Link>
        <Link to="/workflows/wf1/builder">open</Link>
        <Routes>
          <Route path="/workflows/:id/builder" element={<WorkflowBuilder />} />
          <Route path="*" element={<p>elsewhere</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const canvasNode = (id: string) =>
  document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;
const drawnEdges = () =>
  [...document.querySelectorAll('.react-flow__edge')].map((e) => e.getAttribute('aria-label'));

async function openStep(id: string) {
  await waitFor(() => {
    expect(canvasNode(id)).toBeInTheDocument();
  });
  fireEvent.click(canvasNode(id));
}

async function leave() {
  fireEvent.click(screen.getByText('leave'));
  // Long enough for the query cache to drop what nobody shows any more.
  await act(() => new Promise((r) => setTimeout(r, 5)));
}

const save = async () => {
  fireEvent.click(screen.getByText('Save'));
  await screen.findByText('Saved successfully');
};

beforeEach(() => {
  mockReactFlowLayout();
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => Promise.resolve(server(url, init)))
  );
  failGet = false;
  gets = 0;
  rolledBackTo = null;
  stored = definition([step('a'), step('b')]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('WorkflowBuilder step panel', () => {
  it('lets the config be typed, through text that is not valid JSON yet', async () => {
    renderBuilder();
    await openStep('a');
    const config = screen.getByDisplayValue('{}');

    fireEvent.change(config, { target: { value: '{"prompt": "h' } });
    expect(config).toHaveValue('{"prompt": "h');
    expect(screen.getByText('Not a JSON object')).toBeInTheDocument();

    fireEvent.change(config, { target: { value: '{"prompt": "hi"}' } });
    expect(config).toHaveValue('{"prompt": "hi"}');
    expect(screen.queryByText('Not a JSON object')).not.toBeInTheDocument();

    await save();
    expect(stored.steps[0].config).toEqual({ prompt: 'hi' });
  });

  it('does not save a step whose config is not a JSON object', async () => {
    renderBuilder();
    await openStep('a');
    fireEvent.change(screen.getByDisplayValue('{}'), { target: { value: '{"a":' } });
    fireEvent.click(screen.getByText('Save'));

    expect(
      await screen.findByText('Step "Step a": the config is not a JSON object')
    ).toBeInTheDocument();
    expect(stored.steps[0].config).toEqual({});
  });

  it('saves a step that was stored without a config', async () => {
    stored = definition([step('a', { config: null as never })]);
    renderBuilder();
    await openStep('a');
    expect(screen.getByDisplayValue('{}')).toBeInTheDocument();
    await save();
    expect(stored.steps[0].config).toEqual({});
  });

  it('shows and saves the chosen error handling', async () => {
    renderBuilder();
    await openStep('a');
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'skip' } });
    expect(screen.getByRole('combobox')).toHaveValue('skip');

    await save();
    expect(stored.steps[0].onError).toBe('skip');
  });
});

describe('the fallback step', () => {
  const chooseFallback = async (id: string) => {
    await openStep(id);
    fireEvent.change(screen.getByLabelText('On Error'), { target: { value: 'fallback' } });
  };

  it('can be chosen among the steps that do not come before', async () => {
    stored = definition(
      [step('a'), step('b', { dependsOn: ['a'] }), step('c')],
      [{ source: 'a', target: 'b' }]
    );
    renderBuilder();
    await chooseFallback('b');
    const choice = screen.getByLabelText('Fallback Step');
    expect([...choice.querySelectorAll('option')].map((o) => o.textContent)).toEqual([
      'None (the workflow fails)',
      'Step c',
    ]);
    fireEvent.change(choice, { target: { value: 'c' } });
    expect(choice).toHaveValue('c');
    await save();
    expect(stored.steps[1]).toMatchObject({ onError: 'fallback', fallbackStepId: 'c' });
  });

  it('is not saved when it was deleted', async () => {
    stored = definition([step('a', { onError: 'fallback', fallbackStepId: 'b' }), step('b')]);
    renderBuilder();
    await openStep('b');
    fireEvent.click(screen.getByText('Delete Step'));
    await openStep('a');
    expect(screen.getByLabelText('Fallback Step')).toHaveValue('');
    await save();
    expect(stored.steps[0]).not.toHaveProperty('fallbackStepId');
  });
});

describe('WorkflowBuilder and the server that runs it', () => {
  it('offers the types of step that the server runs, with the settings they read', async () => {
    renderBuilder();
    await openStep('a');
    const palette = within(screen.getByText('Step Types').parentElement!);
    expect(palette.getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Agent',
      'Condition',
      'Transform',
      'Delay',
    ]);
    fireEvent.click(palette.getByRole('button', { name: 'Transform' }));
    await save();
    expect(stored.steps.at(-1)).toMatchObject({
      type: 'transform',
      config: { outputTemplate: '' },
    });
  });
});

describe('WorkflowBuilder and the stored definition', () => {
  it('shows the saved steps when it is opened again', async () => {
    renderBuilder();
    await openStep('a');
    fireEvent.click(screen.getByText('Transform'));
    await save();
    expect(stored.steps).toHaveLength(3);

    await leave();
    fireEvent.click(screen.getByText('open'));
    await waitFor(() => {
      expect(document.querySelectorAll('.react-flow__node')).toHaveLength(3);
    });
  });

  it('opens with what is stored now, not with what it was when last opened', async () => {
    renderBuilder();
    await openStep('a');
    await leave();
    stored = definition([step('a'), step('b'), step('c')]);

    fireEvent.click(screen.getByText('open'));
    await waitFor(() => {
      expect(document.querySelectorAll('.react-flow__node')).toHaveLength(3);
    });
  });

  it('shows the restored version after a rollback', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    rolledBackTo = definition([step('old')]);
    renderBuilder();
    await openStep('a');
    fireEvent.click(screen.getByText('History'));
    fireEvent.click(await screen.findByText('rollback'));

    await waitFor(() => {
      expect(canvasNode('old')).toBeInTheDocument();
    });
    expect(canvasNode('a')).not.toBeInTheDocument();
    await save();
    expect(stored.steps.map((s) => s.id)).toEqual(['old']);
  });

  it('says that the workflow could not be loaded instead of offering an empty one', async () => {
    failGet = true;
    renderBuilder();
    expect(await screen.findByRole('alert')).toHaveTextContent('database down');
    expect(screen.queryByText('Save')).not.toBeInTheDocument();

    failGet = false;
    fireEvent.click(screen.getByText('Try again'));
    await openStep('a');
    expect(gets).toBe(2);
  });

  it('keeps step fields it has no control for', async () => {
    stored = definition([step('a', { triggerMode: 'any' } as Partial<WorkflowStep>)]);
    renderBuilder();
    await openStep('a');
    await save();
    expect(stored.steps[0]).toHaveProperty('triggerMode', 'any');
  });
});

describe('WorkflowBuilder edges', () => {
  it('draws the stored edges, and dependencies stored without one', async () => {
    stored = definition(
      [step('a'), step('b', { dependsOn: ['a'] }), step('c', { dependsOn: ['b'] })],
      [{ source: 'a', target: 'b', label: 'ok' }]
    );
    renderBuilder();
    await waitFor(() => {
      expect(drawnEdges()).toHaveLength(2);
    });
    await save();
    expect(stored.steps.map((s) => s.dependsOn)).toEqual([[], ['a'], ['b']]);
    expect(stored.edges).toEqual([
      { source: 'a', target: 'b', label: 'ok' },
      { source: 'b', target: 'c' },
    ]);
  });

  it('connects two steps, but not into a cycle', async () => {
    renderBuilder();
    await openStep('a');
    const connect = (from: string, to: string) => {
      fireEvent.click(canvasNode(from).querySelector('.react-flow__handle.source')!);
      fireEvent.click(canvasNode(to).querySelector('.react-flow__handle.target')!);
    };
    connect('a', 'b');
    await waitFor(() => {
      expect(drawnEdges()).toHaveLength(1);
    });
    connect('b', 'a');
    await save();
    expect(stored.steps.map((s) => s.dependsOn)).toEqual([[], ['a']]);
  });
});
