// @vitest-environment jsdom
/** The autonomy tab against the answers of crates/sy-core/src/routes/autonomy.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen, fireEvent, waitFor } from '@testing-library/react';
import { AutonomyTab } from './SecurityAutonomyTab';
import { mockServer, reply, type ServerCall } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';

const NOW = 1_760_000_000_000;
const item = (id: string, section: string) => ({
  id,
  section,
  text: `Question ${id}`,
  status: 'pending',
  note: '',
});
const run = {
  id: 'run1',
  name: 'Q1 review',
  status: 'in_progress',
  items: [item('A1', 'A'), item('B1', 'B'), item('C1', 'C'), item('D1', 'D')],
  createdAt: NOW,
};
const overview = {
  byLevel: {
    L1: [],
    L2: [],
    L3: [],
    L4: [],
    L5: [
      {
        id: 'sk1',
        name: 'Deploy bot',
        type: 'skill',
        autonomyLevel: 'L5',
        emergencyStopProcedure: 'Call ops',
      },
    ],
  },
  totals: { L1: 0, L2: 0, L3: 0, L4: 0, L5: 1 },
};
const routes = () => ({
  'GET /autonomy/overview': { overview },
  'GET /autonomy/audits': { runs: [run] },
  'GET /autonomy/audits/run1': { run },
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function openRegistry() {
  renderWithQuery(<AutonomyTab />);
  fireEvent.click(screen.getByText('Emergency Stop Registry'));
}

async function openRun() {
  renderWithQuery(<AutonomyTab />);
  fireEvent.click(screen.getByText('Audit Wizard'));
  fireEvent.click(await screen.findByText('Q1 review'));
  await screen.findByText('Question A1');
}

describe('Autonomy tab with the server answers', () => {
  it('lists the L5 items with a stop button that stops them', async () => {
    const server = mockServer({
      ...routes(),
      'POST /autonomy/emergency-stop/skill/sk1': { success: true, type: 'skill', id: 'sk1' },
    });
    await openRegistry();
    expect(await screen.findByText('Deploy bot')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Emergency Stop'));
    server.routes['GET /autonomy/overview'] = {
      overview: { byLevel: { ...overview.byLevel, L5: [] }, totals: { ...overview.totals, L5: 0 } },
    };
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(await screen.findByText('No L5 items found.')).toBeInTheDocument();
    expect(server.to('POST /autonomy/emergency-stop/skill/sk1')).toHaveLength(1);
  });

  it('says that an emergency stop failed and leaves the item in the list', async () => {
    mockServer({
      ...routes(),
      'POST /autonomy/emergency-stop/skill/sk1': reply(404, { error: 'skill not found' }),
    });
    await openRegistry();
    fireEvent.click(await screen.findByText('Emergency Stop'));
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '"Deploy bot" was not stopped: skill not found'
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('Deploy bot')).toBeInTheDocument();
  });

  it('does not say that there is nothing to stop when the overview failed', async () => {
    mockServer({
      ...routes(),
      'GET /autonomy/overview': reply(500, { error: 'Internal server error' }),
    });
    await openRegistry();
    expect(await screen.findByRole('alert')).toHaveTextContent('Internal server error');
    expect(screen.queryByText('No L5 items found.')).not.toBeInTheDocument();
  });

  it('shows why an audit was not started, and keeps its name', async () => {
    const server = mockServer({
      ...routes(),
      'POST /autonomy/audits': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<AutonomyTab />);
    fireEvent.click(screen.getByText('Audit Wizard'));
    const name = screen.getByPlaceholderText(/Audit name/);
    fireEvent.change(name, { target: { value: 'Q2 review' } });
    fireEvent.click(screen.getByText('Start Audit'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(name).toHaveValue('Q2 review');
    expect(server.to('POST /autonomy/audits')[0].body).toEqual({ name: 'Q2 review' });
  });

  it('saves a note once, when its field is left', async () => {
    const server = mockServer({
      ...routes(),
      'PUT /autonomy/audits/run1/items/A1': ({ body }: ServerCall) => ({
        run: { ...run, items: [{ ...run.items[0], ...(body as object) }, ...run.items.slice(1)] },
      }),
    });
    await openRun();
    const note = screen.getByPlaceholderText('Notes (optional)');
    for (const value of ['T', 'Tw', 'Two owners']) fireEvent.change(note, { target: { value } });
    expect(note).toHaveValue('Two owners');
    expect(server.to('PUT /autonomy/audits/run1/items/A1')).toHaveLength(0);
    fireEvent.blur(note);
    fireEvent.click(screen.getByText('pass'));
    await waitFor(() => {
      expect(server.to('PUT /autonomy/audits/run1/items/A1').map((c) => c.body)).toEqual([
        { status: 'pending', note: 'Two owners' },
        { status: 'pass', note: 'Two owners' },
      ]);
    });
  });

  it('does not take a status back with a note that is saved before its answer is there', async () => {
    let answerStatus = () => {};
    const changed = (body: unknown) => ({
      run: { ...run, items: [{ ...run.items[0], ...(body as object) }, ...run.items.slice(1)] },
    });
    const server = mockServer({
      ...routes(),
      'PUT /autonomy/audits/run1/items/A1': ({ body }: ServerCall) =>
        server.to('PUT /autonomy/audits/run1/items/A1').length === 1
          ? new Promise((resolve) => {
              answerStatus = () => {
                resolve(changed(body));
              };
            })
          : changed(body),
    });
    await openRun();
    fireEvent.click(screen.getByText('pass'));
    const note = screen.getByPlaceholderText('Notes (optional)');
    fireEvent.change(note, { target: { value: 'Two owners' } });
    fireEvent.blur(note);
    await waitFor(() => {
      expect(server.to('PUT /autonomy/audits/run1/items/A1')).toHaveLength(1);
    });
    answerStatus();
    await waitFor(() => {
      expect(server.to('PUT /autonomy/audits/run1/items/A1').at(-1)!.body).toEqual({
        status: 'pass',
        note: 'Two owners',
      });
    });
  });

  it('keeps a note that was not saved and says why', async () => {
    mockServer({
      ...routes(),
      'PUT /autonomy/audits/run1/items/A1': reply(404, { error: 'Audit run or item not found' }),
    });
    await openRun();
    const note = screen.getByPlaceholderText('Notes (optional)');
    fireEvent.change(note, { target: { value: 'Two owners' } });
    fireEvent.blur(note);
    expect(await screen.findByRole('alert')).toHaveTextContent('Audit run or item not found');
    expect(note).toHaveValue('Two owners');
  });

  it('shows the report that finalizing returned', async () => {
    mockServer({
      ...routes(),
      'POST /autonomy/audits/run1/finalize': {
        run: { ...run, status: 'completed', completedAt: NOW, reportMarkdown: '# Autonomy report' },
      },
    });
    await openRun();
    for (let i = 0; i < 3; i++) fireEvent.click(screen.getByText('Next section →'));
    fireEvent.click(screen.getByText('Finalize & Generate Report'));
    expect(await screen.findByText('# Autonomy report')).toBeInTheDocument();
  });
});
