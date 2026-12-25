// @vitest-environment jsdom
/** The task lists against the answers of crates/sy-core/src/routes/tasks.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { OpenTasks } from './TaskHistory';
import { AutomationsSecurityTab } from './security/SecurityAutomationsTab';
import { mockServer, reply, type ServerCall } from '../test/mock-server';

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  type: 'execute',
  name: `Task ${id}`,
  inputHash: 'x',
  status: 'pending',
  securityContext: {},
  timeoutMs: 1000,
  createdAt: 1_760_000_000_000,
  ...over,
});

/** GET /tasks over `rows`: filters by status and returns 100 per request at most. */
const listing =
  (rows: ReturnType<typeof row>[]) =>
  ({ query }: ServerCall) => {
    const matching = rows.filter((r) => !query.get('status') || r.status === query.get('status'));
    const offset = Number(query.get('offset') ?? 0);
    const limit = Math.min(Number(query.get('limit') ?? 50), 100);
    return { tasks: matching.slice(offset, offset + limit), total: matching.length };
  };

function open(element: ReactElement, routes: Record<string, unknown>, path = '/automation') {
  const server = mockServer({
    'GET /soul/personalities': { personalities: [] },
    'GET /tasks': listing([]),
    ...routes,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={client}>{element}</QueryClientProvider>
    </MemoryRouter>
  );
  return { server, user: userEvent.setup() };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('OpenTasks', () => {
  it('saves an edit, also one that empties the description', async () => {
    const task = row('a', { description: 'old' });
    const { server, user } = open(<OpenTasks />, {
      'GET /tasks': listing([task]),
      'PUT /tasks/a': reply(400, { error: 'name must not be empty' }),
    });
    await user.click(await screen.findByTitle('Edit task'));
    await user.clear(screen.getByDisplayValue('old'));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('name must not be empty')).toBeInTheDocument();
    expect(server.to('PUT /tasks/a')[0].body).toEqual({
      name: 'Task a',
      type: 'execute',
      description: '',
    });

    server.routes['PUT /tasks/a'] = { ...task, description: '' };
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(screen.queryByText('Edit Task')).not.toBeInTheDocument();
    });
  });

  it('shows why a task could not be deleted', async () => {
    const { user } = open(<OpenTasks />, {
      'GET /tasks': listing([row('a')]),
      'DELETE /tasks/a': reply(500, { error: 'Internal server error' }),
    });
    await user.click(await screen.findByTitle('Delete task'));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(
      await screen.findByText('Could not delete the task: Internal server error')
    ).toBeInTheDocument();
  });

  it('finds active tasks behind any number of finished ones', async () => {
    const finished = Array.from({ length: 150 }, (_, i) => row(`f${i}`, { status: 'completed' }));
    open(<OpenTasks />, {
      'GET /tasks': listing([...finished, row('p'), row('r', { status: 'running' })]),
    });
    expect(await screen.findByText('Task p')).toBeInTheDocument();
    expect(screen.getByText('Task r')).toBeInTheDocument();
  });

  it('does not show a failed request as "No active tasks"', async () => {
    open(<OpenTasks />, { 'GET /tasks': reply(503, { error: 'Database not available' }) });
    expect(
      await screen.findByText('Could not load the tasks: Database not available')
    ).toBeInTheDocument();
    expect(screen.queryByText('No active tasks')).not.toBeInTheDocument();
  });

  it('takes a picked day as a whole day', async () => {
    const { server } = open(<OpenTasks />, {});
    await screen.findByText('No active tasks');
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2026-03-01' } });
    fireEvent.change(screen.getByLabelText('To date'), { target: { value: '2026-03-02' } });
    await waitFor(() => {
      const { query } = server.to('GET /tasks').at(-1)!;
      expect(query.get('from')).toBe(new Date(2026, 2, 1).toISOString());
      expect(query.get('to')).toBe(new Date(2026, 2, 2, 23, 59, 59, 999).toISOString());
    });
    expect(screen.getByLabelText('To date')).toHaveValue('2026-03-02');
  });

  it('lets the year of a day be typed', async () => {
    open(<OpenTasks />, {});
    await screen.findByText('No active tasks');
    // What the browser reports after the first digit of the year; any other value would empty it
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '0002-03-01' } });
    expect(screen.getByLabelText('From date')).toHaveValue('0002-03-01');
  });
});

describe('the task export', () => {
  async function exportJson(rows: ReturnType<typeof row>[]) {
    let exported: Blob | undefined;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      exported = blob as Blob;
      return 'blob:x';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockReturnValue(undefined);
    const { server, user } = open(<AutomationsSecurityTab />, { 'GET /tasks': listing(rows) });
    await user.click(await screen.findByText('Tasks'));
    await user.click(await screen.findByLabelText('Export JSON'));
    await waitFor(() => {
      expect(exported).toBeDefined();
    });
    return { server, tasks: JSON.parse(await exported!.text()) as unknown[] };
  }

  it('holds every task, reading on past the first 100', async () => {
    const { server, tasks } = await exportJson(
      Array.from({ length: 250 }, (_, i) => row(`t${i}`, { status: 'completed' }))
    );
    expect(tasks).toHaveLength(250);
    const pages = server.to('GET /tasks').filter((c) => c.query.get('limit') === '100');
    expect(pages.map((c) => c.query.get('offset'))).toEqual([null, '100', '200']);
    // One fixed end, so that new tasks do not shift the pages
    expect(new Set(pages.map((c) => c.query.get('to'))).size).toBe(1);
  });
});
