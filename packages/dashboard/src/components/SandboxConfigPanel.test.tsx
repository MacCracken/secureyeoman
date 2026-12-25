// @vitest-environment jsdom
/** The sandbox panel against the answers of /sandbox. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import SandboxConfigPanel from './SandboxConfigPanel';
import { mockServer, notImplemented, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';

const landlock = {
  technology: 'landlock',
  available: true,
  strength: 50,
  missingPrerequisites: [],
  installHint: '',
};
/** What sy-core answers: it runs no sandbox. */
const routes = {
  'GET /sandbox/status': {
    enabled: false,
    technology: 'none',
    sandboxType: 'NoopSandbox',
    strength: 0,
    capabilities: { landlock: true, landlockAbi: 6, seccomp: true, platform: 'linux' },
  },
  'GET /sandbox/capabilities': {
    technologies: [landlock],
    activeTechnology: 'none',
    activeStrength: 0,
  },
  'GET /sandbox/health': {
    healthy: true,
    technology: 'none',
    lastChecked: '2026-12-01T00:00:00Z',
    checkDurationMs: 3,
    error: null,
  },
};

describe('Sandbox panel', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows what the host offers, and that no sandbox is active', async () => {
    mockServer(routes);
    renderWithQuery(<SandboxConfigPanel />);

    expect(await screen.findByText('landlock')).toBeInTheDocument();
    expect(await screen.findByText('Healthy')).toHaveTextContent('Healthy(3ms)');
    expect(await screen.findByText(/No sandbox is active/)).toBeInTheDocument();
    expect(screen.queryByText('NoopSandbox')).not.toBeInTheDocument();
    // There is nothing to switch
    expect(screen.queryByRole('button', { name: 'Use' })).not.toBeInTheDocument();
  });

  it('says that the health is unknown when the answer does not tell', async () => {
    mockServer({ ...routes, 'GET /sandbox/health': { status: 'ok' } });
    renderWithQuery(<SandboxConfigPanel />);

    expect(await screen.findByText('Unknown')).toBeInTheDocument();
    expect(screen.queryByText('Degraded')).not.toBeInTheDocument();
    expect(screen.queryByText(/undefined/)).not.toBeInTheDocument();
  });

  it('says why nothing is known when the requests fail', async () => {
    const down = reply(403, { error: 'Insufficient permissions' });
    mockServer({
      'GET /sandbox/status': down,
      'GET /sandbox/capabilities': down,
      'GET /sandbox/health': down,
    });
    renderWithQuery(<SandboxConfigPanel />);

    expect(
      await screen.findByText('The health check failed: Insufficient permissions')
    ).toBeInTheDocument();
    expect(
      await screen.findByText('The technologies could not be loaded: Insufficient permissions')
    ).toBeInTheDocument();
    expect(screen.getByText('Unknown')).toBeInTheDocument();
  });

  it('shows why the technology was not switched', async () => {
    const message = 'This server does not run code in a sandbox, so there is none to configure';
    const server = mockServer({
      ...routes,
      'GET /sandbox/status': {
        enabled: true,
        technology: 'auto',
        sandboxType: 'SeccompSandbox',
        strength: 40,
      },
      'PATCH /sandbox/config': notImplemented(message),
    });
    renderWithQuery(<SandboxConfigPanel />);
    await userEvent.click(await screen.findByRole('button', { name: 'Use' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(server.to('PATCH /sandbox/config')[0].body).toEqual({ technology: 'landlock' });
  });
});
