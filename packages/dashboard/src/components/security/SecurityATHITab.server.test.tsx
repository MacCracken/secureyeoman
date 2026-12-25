// @vitest-environment jsdom
/** The threat scenarios against the answers of /security/athi. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ATHITab } from './SecurityATHITab';
import { mockServer, reply } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';

const scenario = {
  id: 's1',
  orgId: null,
  title: 'Poisoned documents',
  description: null,
  actor: 'insider',
  techniques: ['data_poisoning'],
  harms: ['misinformation'],
  impacts: ['ip_theft'],
  likelihood: 4,
  severity: 5,
  riskScore: 20,
  mitigations: [],
  linkedEventIds: [],
  status: 'identified',
  createdBy: 'admin',
  createdAt: 1764590400000,
  updatedAt: 1764590400000,
};
const routes = {
  'GET /security/athi/scenarios': { items: [scenario], total: 1 },
  'GET /security/athi/matrix': {
    matrix: [
      {
        actor: 'insider',
        technique: 'data_poisoning',
        count: 1,
        avgRiskScore: 20,
        maxRiskScore: 20,
        scenarioIds: ['s1'],
      },
    ],
  },
  'GET /security/athi/summary': {
    summary: {
      totalScenarios: 1,
      byStatus: { identified: 1 },
      byActor: { insider: 1 },
      topRisks: [scenario],
      averageRiskScore: 20,
      mitigationCoverage: 0,
    },
  },
};

describe('Threat scenarios', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows the scenarios, the matrix and the summary the server sends', async () => {
    mockServer(routes);
    renderWithQuery(<ATHITab />);

    const row = (await screen.findByText('Poisoned documents')).closest('tr')!;
    expect(row).toHaveTextContent('Insider');
    expect(row).toHaveTextContent('20');
    expect(await screen.findByTitle('Count: 1, Avg: 20, Max: 20')).toHaveTextContent('20');
    expect(screen.getByText('Total Scenarios').parentElement).toHaveTextContent('1');
    expect(screen.getByText('Mitigation Coverage').parentElement).toHaveTextContent('0%');
  });

  it('claims no coverage while there is nothing to cover', async () => {
    mockServer({
      'GET /security/athi/scenarios': { items: [], total: 0 },
      'GET /security/athi/matrix': { matrix: [] },
      'GET /security/athi/summary': {
        summary: {
          totalScenarios: 0,
          byStatus: {},
          byActor: {},
          topRisks: [],
          averageRiskScore: 0,
          mitigationCoverage: 100,
        },
      },
    });
    renderWithQuery(<ATHITab />);
    expect((await screen.findByText('Mitigation Coverage')).parentElement).toHaveTextContent(
      /^-Mitigation/
    );
    expect(screen.queryByText('100%')).not.toBeInTheDocument();
  });

  it('creates a scenario', async () => {
    const server = mockServer({
      ...routes,
      'POST /security/athi/scenarios': reply(201, { scenario }),
    });
    renderWithQuery(<ATHITab />);
    await userEvent.click(await screen.findByRole('button', { name: 'New Scenario' }));
    const modal = within(screen.getByTestId('athi-scenario-modal'));
    await userEvent.type(modal.getAllByRole('textbox')[0], 'Poisoned documents');
    await userEvent.click(modal.getByRole('button', { name: 'Create' }));

    await waitFor(() => {
      expect(screen.queryByTestId('athi-scenario-modal')).not.toBeInTheDocument();
    });
    expect(server.to('POST /security/athi/scenarios')[0].body).toEqual({
      title: 'Poisoned documents',
      description: '',
      actor: 'cybercriminal',
      techniques: ['prompt_injection'],
      harms: ['data_breach'],
      impacts: ['regulatory_penalty'],
      likelihood: 3,
      severity: 3,
      mitigations: [],
      status: 'identified',
    });
  });

  it('keeps the form and shows why a scenario was not saved', async () => {
    mockServer({
      ...routes,
      'PUT /security/athi/scenarios/s1': reply(404, { error: 'Scenario not found' }),
    });
    renderWithQuery(<ATHITab />);
    await userEvent.click(await screen.findByTitle('Edit'));
    const modal = within(screen.getByTestId('athi-scenario-modal'));
    await userEvent.type(modal.getByDisplayValue('Poisoned documents'), ' 2');
    await userEvent.click(modal.getByRole('button', { name: 'Save' }));

    expect(await modal.findByRole('alert')).toHaveTextContent(
      'The scenario was not saved: Scenario not found'
    );
    expect(modal.getByDisplayValue('Poisoned documents 2')).toBeInTheDocument();
  });

  it('asks for at least one harm before it saves', async () => {
    mockServer(routes);
    renderWithQuery(<ATHITab />);
    await userEvent.click(await screen.findByTitle('Edit'));
    const modal = within(screen.getByTestId('athi-scenario-modal'));
    await userEvent.click(modal.getByRole('button', { name: 'Misinformation' }));

    expect(modal.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('shows why a scenario was not deleted', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mockServer({
      ...routes,
      'DELETE /security/athi/scenarios/s1': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<ATHITab />);
    await userEvent.click(await screen.findByTitle('Delete'));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The scenario was not deleted: Database not available'
    );
  });

  it('does not say there are no scenarios when they cannot be loaded', async () => {
    mockServer({
      ...routes,
      'GET /security/athi/scenarios': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<ATHITab />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The scenarios could not be loaded: Database not available'
    );
    expect(screen.queryByText(/No threat scenarios found/)).not.toBeInTheDocument();
  });
});
