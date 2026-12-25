// @vitest-environment jsdom
/** The panel against the answers of crates/sy-core/src/routes/{simulation,personalities}.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SimulationPanel } from './SimulationPanel';
import { mockServer, notImplemented, reply } from '../../test/mock-server';

const NO_ENGINE = 'sy-core has no simulation tick engine yet';
const tick = {
  id: 't1',
  personalityId: 'p',
  mode: 'realtime',
  tickIntervalMs: 1000,
  timeScale: 1,
  paused: true,
  currentTick: 7,
  simTimeEpoch: 0,
  lastTickAt: null,
  createdAt: 1,
  updatedAt: 1,
};
const mood = {
  id: 'm1',
  personalityId: 'p',
  valence: 0.5,
  arousal: 0.5,
  dominance: 0.5,
  label: 'happy',
  decayRate: 0.05,
  baselineValence: 0,
  baselineArousal: 0,
  updatedAt: 1,
};

function open(routes: Record<string, unknown>) {
  const server = mockServer({
    'GET /simulation/tick/p': reply(404, { error: 'Tick config not found' }),
    'GET /simulation/spatial/p/entities': { items: [] },
    'GET /simulation/spatial/p/zones': { items: [] },
    'GET /simulation/relationships/p': { items: [] },
    'GET /simulation/groups/p': { items: [] },
    'GET /personalities/p/mood': reply(404, { error: 'Mood state not found' }),
    'GET /personalities/p/mood/history': { items: [] },
    ...routes,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SimulationPanel />
    </QueryClientProvider>
  );
  fireEvent.change(screen.getByTestId('personality-id-input'), { target: { value: 'p' } });
  return { server, user: userEvent.setup() };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('SimulationPanel', () => {
  it('says why a simulation does not start', async () => {
    const { server, user } = open({ 'POST /simulation/tick/p': notImplemented(NO_ENGINE) });
    await user.click(await screen.findByTestId('start-btn'));
    expect(
      await screen.findByText(`Could not start the simulation: ${NO_ENGINE}`)
    ).toBeInTheDocument();
    expect(server.to('POST /simulation/tick/p')[0].body).toEqual({
      mode: 'realtime',
      tickIntervalMs: 1000,
      timeScale: 1,
    });
  });

  it('says why a stored simulation does not go on, and removes it', async () => {
    const { server, user } = open({
      'GET /simulation/tick/p': tick,
      'POST /simulation/tick/p/resume': notImplemented(NO_ENGINE),
      'POST /simulation/tick/p/advance': notImplemented(`${NO_ENGINE}!`),
      'DELETE /simulation/tick/p': reply(204),
    });
    await user.click(await screen.findByTestId('resume-btn'));
    expect(
      await screen.findByText(`Could not control the simulation: ${NO_ENGINE}`)
    ).toBeInTheDocument();
    await user.click(screen.getByTestId('advance-btn'));
    expect(
      await screen.findByText(`Could not control the simulation: ${NO_ENGINE}!`)
    ).toBeInTheDocument();

    server.routes['GET /simulation/tick/p'] = reply(404, { error: 'Tick config not found' });
    await user.click(screen.getByTestId('delete-btn'));
    expect(await screen.findByTestId('start-btn')).toBeInTheDocument();
  });

  it('does not go on asking for a simulation or a mood that is not there', async () => {
    vi.useFakeTimers();
    const { server } = open({});
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(server.to('GET /simulation/tick/p')).toHaveLength(1);
    expect(server.to('GET /personalities/p/mood')).toHaveLength(1);
  });

  it('shows a mood after the first event', async () => {
    const { server, user } = open({});
    await user.click(screen.getByTestId('tab-mood'));
    expect(await screen.findByText(/No mood state found/)).toBeInTheDocument();
    await user.type(screen.getByTestId('mood-event-type'), 'praise');
    server.routes['POST /personalities/p/mood/event'] = () => {
      server.routes['GET /personalities/p/mood'] = mood;
      return mood;
    };
    await user.click(screen.getByTestId('submit-mood-event-btn'));
    expect(await screen.findByTestId('mood-label')).toHaveTextContent('happy');
  });

  it('shows why an event was refused', async () => {
    const { user } = open({
      'POST /personalities/p/mood/event': reply(400, {
        error: 'valenceDelta must be between -2 and 2',
      }),
    });
    await user.click(screen.getByTestId('tab-mood'));
    await user.type(await screen.findByTestId('mood-event-type'), 'praise');
    await user.click(screen.getByTestId('submit-mood-event-btn'));
    expect(await screen.findByText(/valenceDelta must be between/)).toBeInTheDocument();
    expect(screen.getByTestId('mood-event-type')).toHaveValue('praise');
  });

  it.each([
    ['tick', 'GET /simulation/tick/p', 'the simulation'],
    ['mood', 'GET /personalities/p/mood', 'the mood'],
    ['spatial', 'GET /simulation/spatial/p/zones', 'the entities and zones'],
    ['relationships', 'GET /simulation/groups/p', 'the relationships and groups'],
  ])('does not show a failed request as empty: %s', async (tab, route, what) => {
    const { user } = open({ [route]: reply(503, { error: 'Database not available' }) });
    await user.click(screen.getByTestId(`tab-${tab}`));
    expect(
      await screen.findByText(`Could not load ${what}: Database not available`)
    ).toBeInTheDocument();
    expect(screen.queryByText(/^No /)).not.toBeInTheDocument();
  });
});
