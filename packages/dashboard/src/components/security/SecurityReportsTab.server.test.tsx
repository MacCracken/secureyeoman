// @vitest-environment jsdom
/** The reports tab against the answers of /reports, /risk/reports and /audit. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ReportsTab } from './SecurityReportsTab';
import { mockServer, reply } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';

const report = {
  id: '0192a',
  title: 'Audit Report - 12/1/2026',
  format: 'csv',
  generatedAt: 1764590400000,
  entryCount: 12,
  sizeBytes: 2048,
};
const noEntries = { entries: [], total: 0, limit: 20, offset: 0 };
const routes = {
  'GET /reports': { reports: [report], total: 1 },
  'GET /risk/departments': { items: [], total: 0 },
  'GET /audit': noEntries,
};

describe('Reports tab', () => {
  let saved: { name: string }[];

  beforeEach(() => {
    saved = [];
    URL.createObjectURL = () => 'blob:report';
    URL.revokeObjectURL = () => {};
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      saved.push({ name: this.download });
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('generates an audit report in the chosen format', async () => {
    const server = mockServer({ ...routes, 'POST /reports/generate': reply(201, { report }) });
    renderWithQuery(<ReportsTab />);
    await userEvent.selectOptions(await screen.findByTestId('report-format-select'), 'html');
    await userEvent.click(screen.getByRole('button', { name: 'Generate' }));

    expect(await screen.findByText('Report generated successfully.')).toBeInTheDocument();
    expect(server.to('POST /reports/generate')[0].body).toEqual({
      title: expect.stringMatching(/^Audit Report/) as string,
      format: 'html',
    });
    await waitFor(() => {
      expect(server.to('GET /reports')).toHaveLength(2);
    });
  });

  it('shows why a report was not generated', async () => {
    mockServer({
      ...routes,
      'POST /reports/generate': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<ReportsTab />);
    await userEvent.click(await screen.findByRole('button', { name: 'Generate' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The report was not generated: Database not available'
    );
  });

  it('does not say there are no reports when they cannot be loaded', async () => {
    mockServer({ ...routes, 'GET /reports': reply(503, { error: 'Database not available' }) });
    renderWithQuery(<ReportsTab />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The reports could not be loaded: Database not available'
    );
    expect(screen.queryByText('No reports generated yet')).not.toBeInTheDocument();
  });

  it('downloads a stored report under its own format', async () => {
    const server = mockServer({ ...routes, 'GET /reports/0192a/download': 'a,b' });
    renderWithQuery(<ReportsTab />);
    await userEvent.click(await screen.findByRole('button', { name: 'Download' }));

    await waitFor(() => {
      expect(saved).toEqual([{ name: 'report-0192a.csv' }]);
    });
    expect(server.to('GET /reports/0192a/download')).toHaveLength(1);
  });

  it('shows why a report could not be downloaded, and saves nothing', async () => {
    mockServer({
      ...routes,
      'GET /reports/0192a/download': reply(404, { error: 'Report not found' }),
    });
    renderWithQuery(<ReportsTab />);
    await userEvent.click(await screen.findByRole('button', { name: 'Download' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The report could not be downloaded: Report not found'
    );
    expect(saved).toEqual([]);
  });
});
