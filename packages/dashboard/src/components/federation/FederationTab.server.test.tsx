// @vitest-environment jsdom
/** The tab against the answers of crates/sy-core/src/routes/federation.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { FederationTab } from './FederationTab';
import { mockServer, reply } from '../../test/mock-server';

const peer = {
  id: 'f1',
  name: 'Partner',
  url: 'https://peer.example.com',
  status: 'unknown',
  features: { knowledge: true, marketplace: true, personalities: false },
  lastSeen: null,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};
const gone = reply(404, { error: 'Peer not found' });

function open(routes: Record<string, unknown>) {
  const server = mockServer({
    'GET /federation/peers': { peers: [peer] },
    'GET /soul/personalities': { personalities: [] },
    ...routes,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <FederationTab />
    </QueryClientProvider>
  );
  return { server, user: userEvent.setup() };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('FederationTab', () => {
  it('sends the url, the name and the secret, and keeps them when the server refuses', async () => {
    const refusal =
      'url must be an http(s) URL that does not point to a private or loopback address';
    const { server, user } = open({
      'POST /federation/peers': reply(400, { error: refusal }),
    });
    await user.click(await screen.findByRole('button', { name: 'Add Peer' }));
    await user.type(
      screen.getByPlaceholderText('https://peer.example.com'),
      'http://localhost:1234'
    );
    await user.type(screen.getByPlaceholderText('My Partner Node'), 'Here');
    await user.type(screen.getByPlaceholderText(/Pre-shared key/), 's3cret');
    await user.click(screen.getByRole('button', { name: 'Add Peer' }));
    expect(await screen.findByText(`Could not add the peer: ${refusal}`)).toBeInTheDocument();
    expect(screen.getByPlaceholderText('My Partner Node')).toHaveValue('Here');
    expect(server.to('POST /federation/peers')[0].body).toEqual({
      url: 'http://localhost:1234',
      name: 'Here',
      sharedSecret: 's3cret',
    });
  });

  it('sends a changed flag bare, and shows the new state', async () => {
    const { server, user } = open({ 'PUT /federation/peers/f1/features': { ok: true } });
    await user.click(await screen.findByLabelText('Expand'));
    server.routes['GET /federation/peers'] = {
      peers: [{ ...peer, features: { ...peer.features, knowledge: false } }],
    };
    await user.click(screen.getAllByRole('switch')[0]);
    await waitFor(() => {
      expect(screen.getAllByRole('switch')[0]).not.toBeChecked();
    });
    expect(server.to('PUT /federation/peers/f1/features')[0].body).toEqual({ knowledge: false });
  });

  it('shows that a peer did not answer its health check', async () => {
    const { server, user } = open({ 'POST /federation/peers/f1/health': { status: 'offline' } });
    expect(await screen.findByText('unknown')).toBeInTheDocument();
    server.routes['GET /federation/peers'] = { peers: [{ ...peer, status: 'offline' }] };
    await user.click(screen.getByTitle('Check health'));
    expect(await screen.findByText('offline')).toBeInTheDocument();
  });

  it('shows why a health check, a flag or a removal failed', async () => {
    const { user } = open({
      'POST /federation/peers/f1/health': gone,
      'PUT /federation/peers/f1/features': gone,
      'DELETE /federation/peers/f1': gone,
    });
    await user.click(await screen.findByTitle('Check health'));
    expect(await screen.findByText('Could not check the peer: Peer not found')).toBeInTheDocument();
    await user.click(screen.getByLabelText('Expand'));
    await user.click(screen.getAllByRole('switch')[0]);
    expect(
      await screen.findByText('Could not change what is shared: Peer not found')
    ).toBeInTheDocument();
    await user.click(screen.getByTitle('Remove peer'));
    expect(
      await screen.findByText('Could not remove the peer: Peer not found')
    ).toBeInTheDocument();
  });

  it('shows that this server cannot import a bundle', async () => {
    const { server, user } = open({
      'POST /federation/personalities/import': reply(501, {
        error: 'Importing a personality bundle is not supported by this server yet',
      }),
    });
    await user.click(await screen.findByRole('button', { name: 'Personality Bundles' }));
    await user.upload(
      screen.getByLabelText('Bundle File'),
      new File(['abc'], 'a.bundle', { type: 'application/octet-stream' })
    );
    // Not before the passphrase is there and the user asks for it
    expect(screen.getByRole('button', { name: 'Import Bundle' })).toBeDisabled();
    await user.type(
      screen.getByPlaceholderText('Passphrase used to encrypt the bundle'),
      'open sesame'
    );
    await user.click(screen.getByRole('button', { name: 'Import Bundle' }));
    expect(
      await screen.findByText('Importing a personality bundle is not supported by this server yet')
    ).toBeInTheDocument();
    expect(screen.queryByText('Personality imported successfully.')).not.toBeInTheDocument();
    expect(server.to('POST /federation/personalities/import')[0].body).toEqual({
      bundle: btoa('abc'),
      passphrase: 'open sesame',
    });
  });

  it('does not offer what the server has no route for', async () => {
    const { user } = open({});
    await user.click(await screen.findByLabelText('Expand'));
    expect(screen.queryByText('Browse peer marketplace')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Personality Bundles' }));
    expect(screen.queryByText(/Export/)).not.toBeInTheDocument();
  });
});
