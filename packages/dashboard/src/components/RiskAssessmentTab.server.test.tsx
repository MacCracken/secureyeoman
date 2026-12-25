// @vitest-environment jsdom
/** The risk assessment tab against the answers of crates/sy-core/src/routes/risk.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen, fireEvent, waitFor } from '@testing-library/react';
import { RiskAssessmentTab } from './RiskAssessmentTab';
import { mockServer, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';

const NOW = 1_760_000_000_000;
const assessment = {
  id: 'a1',
  name: 'Weekly',
  status: 'completed',
  assessmentTypes: ['security'],
  windowDays: 7,
  compositeScore: 40,
  riskLevel: 'medium',
  domainScores: { security: 40 },
  findings: [],
  findingsCount: 0,
  options: {},
  createdAt: NOW,
  completedAt: NOW,
};
const finding = {
  id: 'f1',
  category: 'cyber',
  severity: 'high',
  title: 'CVE-2026-0001',
  status: 'open',
  importedAt: NOW,
};
const feed = {
  id: 'fd1',
  name: 'NVD',
  sourceType: 'manual',
  category: 'cyber',
  enabled: true,
  config: {},
  recordCount: 1,
  createdAt: NOW,
  updatedAt: NOW,
};
const routes = () => ({
  'GET /risk/assessments': { items: [assessment], total: 1 },
  'GET /risk/assessments/a1': { assessment },
  'GET /risk/findings': { items: [finding], total: 1 },
  'GET /risk/feeds': { feeds: [feed] },
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Risk assessment tab with the server answers', () => {
  it('shows a failed load as such, not as an empty list', async () => {
    const failed = reply(503, { error: 'Database not available' });
    mockServer({
      'GET /risk/assessments': failed,
      'GET /risk/findings': failed,
      'GET /risk/feeds': failed,
    });
    renderWithQuery(<RiskAssessmentTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(screen.queryByText('No assessments yet')).not.toBeInTheDocument();
    for (const [tab, empty] of [
      ['Assessments', 'No assessments yet.'],
      ['Findings', 'No external findings found.'],
      ['External Feeds', 'No external feeds configured.'],
    ]) {
      fireEvent.click(screen.getByRole('button', { name: tab }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
      expect(screen.queryByText(empty)).not.toBeInTheDocument();
    }
  });

  it('does not offer to run an assessment, which this server cannot do', async () => {
    mockServer({ ...routes(), 'GET /risk/assessments': { items: [], total: 0 } });
    renderWithQuery(<RiskAssessmentTab />);
    expect(
      await screen.findByText('This server cannot run a risk assessment yet.')
    ).toBeInTheDocument();
    expect(screen.queryByText(/Run Assessment/)).not.toBeInTheDocument();
  });

  it('shows why a report could not be downloaded', async () => {
    mockServer({
      ...routes(),
      'GET /risk/assessments/a1/report/html': reply(404, { error: 'Report not found' }),
    });
    renderWithQuery(<RiskAssessmentTab />);
    fireEvent.click(screen.getByRole('button', { name: 'Assessments' }));
    fireEvent.click(await screen.findByText('Weekly'));
    fireEvent.click(await screen.findByText('HTML'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Report not found');
  });

  it('acknowledges and resolves a finding, and shows a refusal', async () => {
    const server = mockServer({
      ...routes(),
      'PATCH /risk/findings/f1/acknowledge': reply(404, { error: 'Finding not found' }),
      'PATCH /risk/findings/f1/resolve': { finding: { ...finding, status: 'resolved' } },
    });
    renderWithQuery(<RiskAssessmentTab />);
    fireEvent.click(screen.getByRole('button', { name: 'Findings' }));
    fireEvent.click(await screen.findByText('CVE-2026-0001'));
    fireEvent.click(screen.getByText('Acknowledge'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Finding not found');

    fireEvent.click(screen.getByText('Resolve'));
    await waitFor(() => {
      expect(server.to('GET /risk/findings')).toHaveLength(2);
    });
    expect(server.to('PATCH /risk/findings/f1/resolve')).toHaveLength(1);
  });

  it('keeps a new feed that the server refused and shows why a feed was not deleted', async () => {
    vi.stubGlobal('confirm', () => true);
    const server = mockServer({
      ...routes(),
      'POST /risk/feeds': reply(400, { error: 'name must be 1-200 characters' }),
      'DELETE /risk/feeds/fd1': reply(500, { error: 'Internal server error' }),
    });
    const { container } = renderWithQuery(<RiskAssessmentTab />);
    fireEvent.click(screen.getByRole('button', { name: 'External Feeds' }));
    await screen.findByText('NVD');
    fireEvent.click(container.querySelector('button.text-destructive')!);
    expect(await screen.findByRole('alert')).toHaveTextContent('Internal server error');

    fireEvent.click(screen.getByText('Add Feed'));
    const name = screen.getByPlaceholderText('e.g. NVD CVE Feed');
    fireEvent.change(name, { target: { value: 'Internal' } });
    fireEvent.click(screen.getByText('Create'));
    expect(await screen.findByText(/name must be 1-200 characters/)).toBeInTheDocument();
    expect(name).toHaveValue('Internal');
    expect(server.to('POST /risk/feeds')[0].body).toEqual({
      name: 'Internal',
      sourceType: 'manual',
      category: 'cyber',
      enabled: true,
    });
  });
});
