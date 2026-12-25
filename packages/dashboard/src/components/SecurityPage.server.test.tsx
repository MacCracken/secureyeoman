// @vitest-environment jsdom
/** The security overview when the server cannot answer. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SecurityPage } from './SecurityPage';
import { mockServer, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';

describe('Security overview', () => {
  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('does not report zero events when they cannot be loaded', async () => {
    mockServer({
      'GET /security/policy': { notEnforced: [] },
      'GET /security/events': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<SecurityPage />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The security events could not be loaded: Database not available'
    );
    expect(screen.queryByText('No security events')).not.toBeInTheDocument();
    expect(screen.getByText('Critical').parentElement).toHaveTextContent('Critical—');
  });

  it('marks the newest audit entries as reviewed, or says why not', async () => {
    const entry = {
      id: 'a1',
      event: 'auth_failure',
      level: 'warn',
      message: 'Wrong password',
      timestamp: 1764590400000,
      metadata: null,
    };
    const server = mockServer({
      'GET /security/policy': { notEnforced: [] },
      'GET /security/events': { events: [], total: 0, limit: 20, offset: 0 },
      'GET /audit': { entries: [entry], total: 1, limit: 20, offset: 0 },
    });
    renderWithQuery(<SecurityPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Reports & Logs' }));
    await screen.findByText('Wrong password');
    expect(screen.getByRole('button', { name: /Mark page reviewed/i })).toBeInTheDocument();

    server.routes['GET /audit'] = reply(503, { error: 'Database not available' });
    await userEvent.click(screen.getByRole('button', { name: 'Mark all reviewed' }));
    expect(
      await screen.findByText('The entries were not marked: Database not available')
    ).toBeInTheDocument();

    server.routes['GET /audit'] = { entries: [entry], total: 1, limit: 1000, offset: 0 };
    await userEvent.click(screen.getByRole('button', { name: 'Mark all reviewed' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Mark page reviewed/i })).not.toBeInTheDocument();
    });
    expect(server.to('GET /audit').at(-1)!.query.get('limit')).toBe('1000');
  });

  it('says why the audit chain could not be checked', async () => {
    mockServer({
      'GET /security/policy': { notEnforced: [] },
      'GET /security/events': { events: [], total: 0, limit: 20, offset: 0 },
      'POST /audit/verify': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<SecurityPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Verify' }));

    expect(
      await screen.findByText('The audit chain could not be checked: Database not available')
    ).toBeInTheDocument();
  });
});
