// @vitest-environment jsdom
/** The page against the answers of crates/sy-core/src/routes/experiments.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ExperimentsPage } from './ExperimentsPage';
import { clearAuthTokens, setAuthTokens } from '../api/client';
import { mockServer, reply } from '../test/mock-server';

const experiment = {
  id: 'e1',
  name: 'Shorter prompt',
  description: '',
  status: 'draft',
  variants: [
    { id: 'v1', name: 'Control', description: '', config: {}, trafficPercent: 50 },
    { id: 'v2', name: 'Variant A', description: '', config: {}, trafficPercent: 50 },
  ],
  results: [],
  startedAt: null,
  completedAt: null,
  createdAt: 1_760_000_000_000,
  updatedAt: 1_760_000_000_000,
};

function open(routes: Record<string, unknown>) {
  const server = mockServer({
    'GET /security/policy': { allowExperiments: true },
    'GET /experiments': { experiments: [experiment], total: 1 },
    ...routes,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ExperimentsPage />
    </QueryClientProvider>
  );
  return { server, user: userEvent.setup() };
}

afterEach(() => {
  clearAuthTokens();
  vi.unstubAllGlobals();
});

describe('ExperimentsPage', () => {
  it('does not show a failed request as "No experiments yet"', async () => {
    open({ 'GET /experiments': reply(503, { error: 'Database not available' }) });
    expect(
      await screen.findByText('Could not load the experiments: Database not available')
    ).toBeInTheDocument();
    expect(screen.queryByText(/No experiments yet/)).not.toBeInTheDocument();
  });

  it('does not show a failed request for the settings as "disabled"', async () => {
    open({ 'GET /security/policy': reply(500, { error: 'Internal server error' }) });
    expect(await screen.findByText(/Could not load the security settings/)).toBeInTheDocument();
    expect(screen.queryByText('Experiments are Disabled')).not.toBeInTheDocument();
  });

  it('keeps an experiment that the server refuses, then creates it', async () => {
    const { server, user } = open({
      'GET /experiments': { experiments: [], total: 0 },
      'POST /experiments': reply(400, { error: 'name must have 1 to 200 characters' }),
    });
    await user.click(await screen.findByRole('button', { name: 'New Experiment' }));
    await user.type(screen.getByPlaceholderText('Experiment name'), 'Shorter prompt');
    await user.click(screen.getByRole('button', { name: 'Create Experiment' }));
    expect(await screen.findByText(/name must have 1 to 200 characters/)).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Experiment name')).toHaveValue('Shorter prompt');
    expect(server.to('POST /experiments')[0].body).toEqual({
      name: 'Shorter prompt',
      description: '',
      variants: [
        { name: 'Control', config: {}, trafficPercent: 50 },
        { name: 'Variant A', config: {}, trafficPercent: 50 },
      ],
    });

    server.routes['POST /experiments'] = reply(201, { experiment });
    server.routes['GET /experiments'] = { experiments: [experiment], total: 1 };
    await user.click(screen.getByRole('button', { name: 'Create Experiment' }));
    expect(await screen.findByText(/2 variants/)).toBeInTheDocument();
  });

  it('starts an experiment and shows why one could not be deleted', async () => {
    const running = { ...experiment, status: 'running', startedAt: 1_760_000_100_000 };
    const { server, user } = open({
      'POST /experiments/e1/start': { experiment: running },
      'DELETE /experiments/e1': reply(404, { error: 'Experiment not found' }),
    });
    const start = await screen.findByTitle('Start experiment');
    server.routes['GET /experiments'] = { experiments: [running], total: 1 };
    await user.click(start);
    expect(await screen.findByText('running')).toBeInTheDocument();

    await user.click(screen.getByTitle('Delete experiment'));
    expect(
      await screen.findByText('Could not delete the experiment: Experiment not found')
    ).toBeInTheDocument();
  });

  it('renews an expired token', async () => {
    setAuthTokens('expired', 'refresh');
    let renewed = false;
    const { server } = open({
      'GET /experiments': () =>
        renewed
          ? { experiments: [experiment], total: 1 }
          : reply(401, { error: 'Token has expired' }),
      'POST /auth/refresh': () => {
        renewed = true;
        return { accessToken: 'fresh', refreshToken: 'refresh2' };
      },
    });
    expect(await screen.findByText('Shorter prompt')).toBeInTheDocument();
    await waitFor(() => {
      expect(server.to('GET /experiments')).toHaveLength(2);
    });
    expect(server.to('POST /auth/refresh')).toHaveLength(1);
  });
});
