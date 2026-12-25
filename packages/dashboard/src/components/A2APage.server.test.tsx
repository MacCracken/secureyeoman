// @vitest-environment jsdom
/** The page against the answers of crates/sy-core/src/routes/a2a.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { A2APage } from './A2APage';
import { mockServer, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';

afterEach(() => {
  vi.unstubAllGlobals();
});

const PEER = {
  id: 'p1',
  name: 'Research',
  url: 'https://research.example.com',
  publicKey: null,
  trustLevel: 'trusted',
  status: 'unknown',
  lastSeen: 1764590400000,
  capabilities: [],
};
const routes = {
  'GET /security/policy': { allowA2A: true },
  'GET /a2a/config': { config: { enabled: false, discoveryMethod: 'manual', trustedPeers: [] } },
  'GET /a2a/peers': { peers: [PEER], total: 1 },
  'GET /a2a/messages': { messages: [], total: 0 },
};

describe('A2APage', () => {
  it('shows why a peer was not removed or downgraded', async () => {
    const server = mockServer({
      ...routes,
      'DELETE /a2a/peers/p1': reply(503, { error: 'Database not available' }),
      'PUT /a2a/peers/p1/trust': reply(403, { error: 'Admin role required' }),
    });
    renderWithQuery(<A2APage />);

    await userEvent.click(await screen.findByTitle('Remove peer'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not remove the peer: Database not available'
    );

    await userEvent.click(screen.getByTitle('Change trust level'));
    await userEvent.selectOptions(screen.getByRole('combobox'), 'untrusted');
    expect(
      await screen.findByText('Could not change the trust level: Admin role required')
    ).toBeInTheDocument();
    expect(server.to('PUT /a2a/peers/p1/trust')[0].body).toEqual({ level: 'untrusted' });
  });

  it('does not say there are no peers or messages when they cannot be loaded', async () => {
    const down = reply(503, { error: 'Database not available' });
    mockServer({ ...routes, 'GET /a2a/peers': down, 'GET /a2a/messages': down });
    renderWithQuery(<A2APage />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the peers');
    expect(screen.queryByText('No peers connected')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Messages' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the messages');
    expect(screen.queryByText('No messages')).not.toBeInTheDocument();
  });

  it('does not call the protocol disabled when its settings cannot be loaded', async () => {
    mockServer({
      ...routes,
      'GET /security/policy': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<A2APage />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the A2A settings');
    expect(screen.queryByText('A2A Protocol Not Enabled')).not.toBeInTheDocument();
  });

  it('offers neither delegation nor discovery, which this server does not have', async () => {
    mockServer({ ...routes, 'GET /a2a/peers': { peers: [], total: 0 } });
    renderWithQuery(<A2APage />);

    expect(await screen.findByText('Add a peer by the URL of its agent.')).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Peers',
      'Capabilities',
      'Messages',
      'Network',
      'Add Peer',
    ]);
  });
});
