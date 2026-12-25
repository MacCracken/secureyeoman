// @vitest-environment jsdom
/** The panel against the answers of crates/sy-core/src/routes/ecosystem.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AgnosticPanel from './AgnosticPanel';
import { mockServer, reply } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';

const service = {
  id: 'agnostic',
  displayName: 'Agnostic Agentic System',
  description: 'Agent crews',
  healthUrl: 'http://127.0.0.1:8000/health',
  url: 'http://127.0.0.1:8000',
  status: 'disconnected',
  enabled: false,
  lastProbeAt: 1_760_000_000_000,
  lastProbeLatencyMs: 12,
  error: null,
  requiredSecrets: [],
  secretsProvisioned: true,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AgnosticPanel', () => {
  it('says whether the platform answers, and asks for nothing that the server lacks', async () => {
    const server = mockServer({
      'POST /ecosystem/services/agnostic/probe': {
        ...service,
        status: 'unreachable',
        error: 'error sending request',
      },
    });
    renderWithQuery(<AgnosticPanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The platform does not answer at http://127.0.0.1:8000: error sending request'
    );
    expect(screen.getByText(/this server has no routes for them/)).toBeInTheDocument();
    expect(screen.queryByText(/Crew Presets/)).not.toBeInTheDocument();

    server.routes['POST /ecosystem/services/agnostic/probe'] = service;
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(
      await screen.findByText('The platform answers at http://127.0.0.1:8000 (12 ms).')
    ).toBeInTheDocument();
    expect(server.calls.filter((c) => c.path.startsWith('/integrations/'))).toEqual([]);
  });

  it('does not call the platform unreachable when the check itself was refused', async () => {
    mockServer({
      'POST /ecosystem/services/agnostic/probe': reply(403, { error: 'Forbidden' }),
    });
    renderWithQuery(<AgnosticPanel />);
    expect(
      await screen.findByText('Could not check whether the platform answers: Forbidden')
    ).toBeInTheDocument();
    expect(screen.queryByText(/does not answer/)).not.toBeInTheDocument();
  });
});
