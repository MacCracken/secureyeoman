// @vitest-environment jsdom
/** The training experiments against the answers of sy-core (routes/training.rs). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ExperimentsTab } from './ExperimentsTab';
import { mockServer, reply } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';

const experiment = (id: string, name: string) => ({
  id,
  name,
  finetuneJobId: null,
  datasetHash: null,
  hyperparameters: {},
  environment: {},
  lossCurve: [],
  evalRunId: null,
  evalMetrics: {},
  status: 'draft',
  notes: null,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
});
const routes = {
  'GET /training/experiments': { experiments: [experiment('a', 'Alpha'), experiment('b', 'Beta')] },
  'GET /training/experiments/diff': {
    hyperparamDiffs: { rank: { a: 8, b: 16 } },
    metricDiffs: { accuracy: { a: 0.5, b: null } },
    lossCurveA: [],
    lossCurveB: [],
  },
};
const first = () => screen.findByRole('combobox', { name: 'First experiment' });
const second = () => screen.getByRole('combobox', { name: 'Second experiment' });

describe('Training experiments', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('compares two experiments, in whichever order they are chosen', async () => {
    const server = mockServer({ ...routes });
    renderWithQuery(<ExperimentsTab />);
    const selectA = await first();
    await userEvent.selectOptions(second(), 'b');
    await userEvent.selectOptions(selectA, 'a');

    expect(await screen.findByText('Hyperparameter Differences')).toBeInTheDocument();
    expect(screen.getByText('0.500')).toBeInTheDocument();
    // Nothing was asked while only one was chosen
    const asked = server.to('GET /training/experiments/diff');
    expect(asked.map((call) => Object.fromEntries(call.query))).toEqual([{ idA: 'a', idB: 'b' }]);
  });

  it('shows why two experiments could not be compared', async () => {
    mockServer({
      ...routes,
      'GET /training/experiments/diff': reply(404, { error: 'One or both experiments not found' }),
    });
    renderWithQuery(<ExperimentsTab />);
    await userEvent.selectOptions(await first(), 'a');
    await userEvent.selectOptions(second(), 'b');

    expect(await screen.findByRole('alert')).toHaveTextContent('One or both experiments not found');
  });

  it('compares no longer with an experiment that has been deleted', async () => {
    const server = mockServer({ ...routes, 'DELETE /training/experiments/b': reply(204) });
    renderWithQuery(<ExperimentsTab />);
    await userEvent.selectOptions(await first(), 'a');
    await userEvent.selectOptions(second(), 'b');
    await screen.findByText('Hyperparameter Differences');

    server.routes['GET /training/experiments'] = { experiments: [experiment('a', 'Alpha')] };
    await userEvent.click(screen.getByRole('button', { name: 'Delete Beta' }));
    expect(await screen.findByText('Select an experiment to view details')).toBeInTheDocument();
    expect(screen.queryByText('Hyperparameter Differences')).not.toBeInTheDocument();
  });

  it('shows failed requests, and keeps the name of a new experiment', async () => {
    const server = mockServer({
      'GET /training/experiments': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<ExperimentsTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(screen.queryByText('No experiments yet.')).not.toBeInTheDocument();

    server.routes['POST /training/experiments'] = reply(400, { error: 'name is required' });
    const name = screen.getByPlaceholderText('Experiment name...');
    await userEvent.type(name, 'Gamma');
    await userEvent.click(screen.getByRole('button', { name: /Create/ }));
    expect(
      await screen.findByText('Could not create the experiment: name is required')
    ).toBeInTheDocument();
    expect(name).toHaveValue('Gamma');
  });
});
