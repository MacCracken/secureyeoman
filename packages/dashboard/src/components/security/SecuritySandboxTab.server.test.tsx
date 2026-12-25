// @vitest-environment jsdom
/** The artifact scans against the answers of /sandbox. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { SandboxTab } from './SecuritySandboxTab';
import { mockServer, notImplemented, reply } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';

const NO_SCANNER =
  'Artifact scanning is not implemented in this server: nothing is scanned or quarantined';
const scan = {
  id: '0192a7c4-aaaa',
  artifactId: 'a1',
  artifactType: 'text/javascript',
  sourceContext: 'code_execution',
  verdict: 'block',
  findingCount: 2,
  worstSeverity: 'high',
  scanDurationMs: 12,
  findings: [],
  createdAt: 1764590400000,
};
const routes = {
  'GET /sandbox/scans/stats': {
    stats: {
      total: 7,
      byVerdict: { pass: 6, block: 1 },
      bySeverity: { high: 1, info: 6 },
      avgDurationMs: 11.5,
      last24h: 0,
    },
  },
  'GET /sandbox/scans': { rows: [scan], items: [scan], total: 1 },
  'GET /sandbox/quarantine': notImplemented(NO_SCANNER),
  'GET /sandbox/policy': { policy: { enabled: false } },
  'GET /sandbox/threats': { patternCount: 0, categories: [], stages: [], patterns: [] },
};

describe('Sandbox tab', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the statistics and the history the server sends', async () => {
    mockServer(routes);
    renderWithQuery(<SandboxTab />);

    expect(await screen.findByText('7')).toBeInTheDocument();
    expect(screen.getByText('Quarantined').parentElement).toHaveTextContent('0');
    expect(screen.getByText('Passed').parentElement).toHaveTextContent('6');
    const row = (await screen.findByText('code_execution')).closest('tr')!;
    expect(row).toHaveTextContent('block');
    expect(row).toHaveTextContent('12ms');
  });

  it('says that there is no scanner instead of an empty quarantine', async () => {
    mockServer(routes);
    renderWithQuery(<SandboxTab />);

    expect(await screen.findByRole('alert')).toHaveTextContent(NO_SCANNER);
    expect(screen.queryByText('No quarantined artifacts.')).not.toBeInTheDocument();
    expect(screen.getByText('Artifact scanning is currently disabled.')).toBeInTheDocument();
  });

  it('shows no figures when they cannot be loaded', async () => {
    const down = reply(503, { error: 'Database not available' });
    mockServer({ ...routes, 'GET /sandbox/scans/stats': down, 'GET /sandbox/scans': down });
    renderWithQuery(<SandboxTab />);

    expect(
      await screen.findByText('The scan statistics could not be loaded: Database not available')
    ).toBeInTheDocument();
    expect(screen.getByText('Total Scans').parentElement).toHaveTextContent('Total Scans—');
    expect(screen.queryByText('No scan records found.')).not.toBeInTheDocument();
  });
});
