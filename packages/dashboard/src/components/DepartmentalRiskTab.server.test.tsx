// @vitest-environment jsdom
/** The risk view against the answers of crates/sy-core/src/routes/risk.rs. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import { DepartmentalRiskTab } from './DepartmentalRiskTab';
import { mockServer, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';

const NOW = 1_760_000_000_000;
const APPETITE = {
  security: 50,
  operational: 50,
  financial: 50,
  compliance: 50,
  reputational: 50,
};
const department = {
  id: 'd1',
  name: 'Engineering',
  description: 'Builds things',
  mission: 'Ship',
  objectives: [{ title: 'Reduce downtime', priority: 'high' }],
  parentId: null,
  teamId: null,
  riskAppetite: APPETITE,
  complianceTargets: [],
  metadata: {},
  tenantId: null,
  createdAt: NOW,
  updatedAt: NOW,
};
const entry = {
  id: 'r1',
  departmentId: 'd1',
  title: 'Old database',
  category: 'technology',
  severity: 'high',
  likelihood: 4,
  impact: 4,
  riskScore: 16,
  mitigations: [],
  status: 'open',
  dueDate: '2026-03-01T00:00:00Z',
  evidenceRefs: [],
  createdAt: NOW,
  updatedAt: NOW,
};
const summary = {
  totalDepartments: 1,
  totalOpenRisks: 7,
  totalOverdueRisks: 0,
  totalCriticalRisks: 0,
  appetiteBreaches: 0,
  averageScore: 41.5,
  departments: [
    {
      id: 'd1',
      name: 'Engineering',
      overallScore: 41.5,
      score: 41.5,
      openRisks: 7,
      criticalRisks: 0,
      appetiteBreaches: 0,
      breached: false,
    },
  ],
};

const routes = () => ({
  'GET /risk/departments': { items: [department], total: 1 },
  'GET /risk/departments/d1/scorecard': {
    scorecard: {
      department,
      latestScore: null,
      openRisks: 1,
      overdueRisks: 0,
      criticalRisks: 0,
      appetiteBreaches: [],
      topRisks: [entry],
    },
  },
  'GET /risk/departments/d1/trend': { trend: [], points: [] },
  'GET /risk/heatmap': { cells: [] },
  'GET /risk/summary': { summary },
  'GET /risk/register': { items: [entry], total: 1 },
});

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function openDepartment() {
  renderWithQuery(<DepartmentalRiskTab />);
  fireEvent.click(screen.getByText('Department Risks'));
  fireEvent.click(await screen.findByText('Engineering'));
}

describe('Risk view with the server answers', () => {
  it('shows the summary of the server', async () => {
    mockServer(routes());
    renderWithQuery(<DepartmentalRiskTab />);
    expect(await screen.findByText('Department Breakdown')).toBeInTheDocument();
    expect(screen.getAllByText('41.5')).toHaveLength(2);
  });

  it('survives a summary in another shape', async () => {
    mockServer({
      ...routes(),
      'GET /risk/summary': { totalRisks: 0, criticalCount: 0, overallScore: 0, trend: 'stable' },
    });
    const { client } = renderWithQuery(<DepartmentalRiskTab />);
    await waitFor(() => {
      expect(client.getQueryState(['risk-summary'])?.status).toBe('success');
    });
    expect(await screen.findByText('No risk summary data available yet.')).toBeInTheDocument();
  });

  it('says that the summary failed instead of that there is none', async () => {
    mockServer({
      ...routes(),
      'GET /risk/summary': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<DepartmentalRiskTab />);
    expect(await screen.findByText(/Database not available/)).toBeInTheDocument();
    expect(screen.queryByText('No risk summary data available yet.')).not.toBeInTheDocument();
  });

  it('keeps the department form open with its text and the message when creating fails', async () => {
    const server = mockServer({
      ...routes(),
      'POST /risk/departments': reply(400, { error: 'name must be 1-200 characters' }),
    });
    renderWithQuery(<DepartmentalRiskTab />);
    fireEvent.click(screen.getByText('Department Risks'));
    fireEvent.click(screen.getByText('New'));
    const name = await screen.findByPlaceholderText('e.g. Engineering');
    fireEvent.change(name, { target: { value: 'Finance' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Department' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('name must be 1-200 characters');
    expect(name).toHaveValue('Finance');
    expect(server.to('POST /risk/departments')[0].body).toMatchObject({
      name: 'Finance',
      riskAppetite: APPETITE,
    });

    server.routes['POST /risk/departments'] = reply(201, { department });
    fireEvent.click(screen.getByRole('button', { name: 'Create Department' }));
    await waitFor(() => {
      expect(screen.queryByTestId('department-form-modal')).not.toBeInTheDocument();
    });
    expect(server.to('GET /risk/departments').length).toBeGreaterThan(1);
  });

  it('sends a cleared mission when a department is edited', async () => {
    const server = mockServer({ ...routes(), 'PUT /risk/departments/d1': { department } });
    renderWithQuery(<DepartmentalRiskTab />);
    fireEvent.click(screen.getByText('Department Risks'));
    fireEvent.click(await screen.findByTitle('Edit'));
    fireEvent.change(await screen.findByPlaceholderText('Department mission statement'), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => {
      expect(server.to('PUT /risk/departments/d1')).toHaveLength(1);
    });
    expect(server.to('PUT /risk/departments/d1')[0].body).toMatchObject({ mission: '' });
  });

  it('sends the due date of a new entry and keeps the form when the server refuses it', async () => {
    const server = mockServer({
      ...routes(),
      'POST /risk/register': reply(500, { error: 'Internal server error' }),
    });
    await openDepartment();
    fireEvent.click(await screen.findByText('Add Risk'));
    const title = await screen.findByPlaceholderText('e.g. Unauthorized API access');
    fireEvent.change(title, { target: { value: 'Expired certificate' } });
    fireEvent.change(screen.getByLabelText('Due Date'), { target: { value: '2027-01-31' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Entry' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Internal server error');
    expect(title).toHaveValue('Expired certificate');
    expect(screen.getByLabelText('Due Date')).toHaveValue('2027-01-31');
    expect(server.to('POST /risk/register')[0].body).toEqual({
      departmentId: 'd1',
      title: 'Expired certificate',
      category: 'operational',
      severity: 'medium',
      likelihood: 3,
      impact: 3,
      dueDate: '2027-01-31',
    });

    server.routes['POST /risk/register'] = reply(201, { entry });
    fireEvent.click(screen.getByRole('button', { name: 'Add Entry' }));
    await waitFor(() => {
      expect(screen.queryByTestId('register-entry-form-modal')).not.toBeInTheDocument();
    });
    expect(server.to('GET /risk/register').length).toBeGreaterThan(1);
  });

  it('shows why a status change, a deletion and a snapshot failed', async () => {
    mockServer({
      ...routes(),
      'PUT /risk/register/r1': reply(400, { error: 'status must be one of: open' }),
      'DELETE /risk/register/r1': reply(404, { error: 'Risk entry not found' }),
      'POST /risk/departments/d1/snapshot': reply(500, { error: 'Internal server error' }),
    });
    await openDepartment();
    fireEvent.change(await screen.findByLabelText('Status for Old database'), {
      target: { value: 'closed' },
    });
    expect(await screen.findByText(/status must be one of: open/)).toBeInTheDocument();
    fireEvent.click(screen.getByTitle('Delete entry'));
    expect(await screen.findByText(/Risk entry not found/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Snapshot'));
    expect(await screen.findByText(/Internal server error/)).toBeInTheDocument();
  });

  it('shows the due date as the day that was entered', async () => {
    mockServer(routes());
    await openDepartment();
    const row = (await screen.findByText('Old database')).closest('tr')!;
    const day = new Date('2026-03-01T00:00:00Z').toLocaleDateString(undefined, {
      timeZone: 'UTC',
    });
    expect(within(row).getByText(day)).toBeInTheDocument();
  });

  it('says that the scorecard failed', async () => {
    mockServer({
      ...routes(),
      'GET /risk/departments/d1/scorecard': reply(404, { error: 'Department not found' }),
    });
    await openDepartment();
    expect(await screen.findByRole('alert')).toHaveTextContent('Department not found');
  });

  it('saves objectives on Done and keeps the text when that fails', async () => {
    const server = mockServer({
      ...routes(),
      'PUT /risk/departments/d1': reply(400, { error: 'objective title must be 1-200 characters' }),
    });
    await openDepartment();
    fireEvent.click(screen.getByText('Intent'));
    fireEvent.click(await screen.findByText('Reduce downtime'));
    const title = screen.getByPlaceholderText('Objective title');
    fireEvent.change(title, { target: { value: 'Reduce downtime to an hour' } });
    expect(server.to('PUT /risk/departments/d1')).toHaveLength(0);
    fireEvent.click(screen.getByText('Done'));
    expect(await screen.findByRole('alert')).toHaveTextContent('objective title must be');
    expect(title).toHaveValue('Reduce downtime to an hour');
    expect(server.to('PUT /risk/departments/d1').map((c) => c.body)).toEqual([
      { objectives: [{ title: 'Reduce downtime to an hour', priority: 'high' }] },
    ]);
  });
});
