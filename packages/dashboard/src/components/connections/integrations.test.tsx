// @vitest-environment jsdom
/** The integrations tab against the answers of crates/sy-core/src/routes/integrations.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConnectionsPage } from '../ConnectionsPage';
import { mockServer, notImplemented, reply } from '../../test/mock-server';

const PLATFORMS = [
  'github',
  'gmail',
  'googlecalendar',
  'jira',
  'linear',
  'notion',
  'todoist',
  'twitter',
];

const row = (over: Record<string, unknown> = {}) => ({
  id: 'int-1',
  platform: 'github',
  displayName: 'Work GitHub',
  enabled: true,
  status: 'connected',
  config: { personalAccessToken: '[REDACTED]' },
  connectedAt: null,
  lastMessageAt: null,
  messageCount: 0,
  errorMessage: null,
  createdAt: 1_760_000_000_000,
  updatedAt: 1_760_000_000_000,
  ...over,
});

const list = (...rows: unknown[]) => ({ integrations: rows, total: rows.length, running: 0 });

function open(tab: string, routes: Record<string, unknown>) {
  const server = mockServer({
    'GET /integrations/platforms': { platforms: PLATFORMS },
    'GET /integrations': list(),
    'GET /auth/oauth/config': { providers: [] },
    'GET /auth/oauth/tokens': [],
    'GET /mcp/servers': { servers: [], total: 0 },
    'GET /ecosystem/services': { services: [] },
    ...routes,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={[`/connections?tab=${tab}`]}>
      <QueryClientProvider client={client}>
        <ConnectionsPage />
      </QueryClientProvider>
    </MemoryRouter>
  );
  return { server, user: userEvent.setup() };
}

async function openGithubForm(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Add Integration' }));
  await user.click(screen.getByText('GitHub'));
  await user.type(screen.getByLabelText('Display Name'), 'Work GitHub');
  await user.type(screen.getByLabelText('Personal Access Token'), 'ghp_1');
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('connecting a platform', () => {
  it('offers what the server supports, stores it and starts it', async () => {
    const { server, user } = open('devops', {});
    server.routes['POST /integrations'] = () => {
      server.routes['GET /integrations'] = list(row());
      return reply(201, { integration: row({ status: 'disconnected' }) });
    };
    server.routes['POST /integrations/int-1/start'] = { message: 'Integration started' };

    await user.click(await screen.findByRole('button', { name: 'Add Integration' }));
    expect(screen.getByText('Jira')).toBeInTheDocument();
    expect(screen.queryByText('GitLab')).not.toBeInTheDocument();
    await user.click(screen.getByText('GitHub'));
    await user.type(screen.getByLabelText('Display Name'), 'Work GitHub');
    await user.type(screen.getByLabelText('Personal Access Token'), 'ghp_1');
    await user.click(screen.getByRole('button', { name: 'Connect' }));

    expect(await screen.findByText('Work GitHub')).toBeInTheDocument();
    expect(screen.queryByText('Connect GitHub')).not.toBeInTheDocument();
    expect(server.to('POST /integrations').map((c) => c.body)).toEqual([
      {
        platform: 'github',
        displayName: 'Work GitHub',
        enabled: true,
        config: { personalAccessToken: 'ghp_1' },
      },
    ]);
    expect(server.to('POST /integrations/int-1/start')).toHaveLength(1);
  });

  it('corrects the stored integration when the credentials were refused, adding no second', async () => {
    const { server, user } = open('devops', {
      'POST /integrations': reply(201, { integration: row({ status: 'disconnected' }) }),
      'POST /integrations/int-1/start': reply(400, { error: 'Bad credentials' }),
      'PUT /integrations/int-1': { integration: row() },
    });
    await openGithubForm(user);
    await user.click(screen.getByRole('button', { name: 'Connect' }));

    expect(await screen.findByText('Bad credentials')).toBeInTheDocument();
    const token = screen.getByLabelText('Personal Access Token');
    expect(token).toHaveValue('ghp_1');

    server.routes['POST /integrations/int-1/start'] = { message: 'Integration started' };
    await user.clear(token);
    await user.type(token, 'ghp_2');
    await user.click(screen.getByRole('button', { name: 'Connect' }));

    await waitFor(() => {
      expect(screen.queryByText('Connect GitHub')).not.toBeInTheDocument();
    });
    expect(server.to('POST /integrations')).toHaveLength(1);
    expect(server.to('PUT /integrations/int-1')[0].body).toEqual({
      displayName: 'Work GitHub',
      enabled: true,
      config: { personalAccessToken: 'ghp_2' },
    });
  });

  it('keeps a form that was opened while the one before was still being stored', async () => {
    let answer = (_: unknown) => {};
    const { server, user } = open('devops', {
      'POST /integrations': () => new Promise((resolve) => (answer = resolve)),
      'POST /integrations/int-1/start': { message: 'Integration started' },
      'POST /integrations/int-2/start': reply(400, { error: 'Bad credentials' }),
    });
    await openGithubForm(user);
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    await user.click(screen.getAllByRole('button', { name: 'Cancel' }).at(-1)!);

    await user.click(await screen.findByRole('button', { name: 'Add Integration' }));
    await user.click(screen.getByText('Jira'));
    await user.type(screen.getByLabelText('Display Name'), 'Issues');
    answer(reply(201, { integration: row() }));
    await waitFor(() => {
      expect(server.to('POST /integrations/int-1/start')).toHaveLength(1);
    });
    await waitFor(() => {
      expect(server.to('GET /integrations')).toHaveLength(2);
    });
    expect(screen.getByLabelText('Display Name')).toHaveValue('Issues');

    server.routes['POST /integrations'] = reply(201, {
      integration: row({ id: 'int-2', platform: 'jira' }),
    });
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    expect(await screen.findByText('Bad credentials')).toBeInTheDocument();
    expect(server.to('POST /integrations').map((c) => c.body)).toMatchObject([
      { platform: 'github' },
      { platform: 'jira', displayName: 'Issues' },
    ]);
    // The credentials of Jira do not go to GitHub
    expect(server.calls.filter((c) => c.method === 'PUT')).toEqual([]);
  });

  it('stores the integration again when the refused one was deleted meanwhile', async () => {
    const { server, user } = open('devops', {
      'POST /integrations': reply(201, { integration: row({ status: 'disconnected' }) }),
      'POST /integrations/int-1/start': reply(400, { error: 'Bad credentials' }),
      'PUT /integrations/int-1': reply(404, { error: 'Integration not found' }),
      'POST /integrations/int-2/start': { message: 'Integration started' },
    });
    await openGithubForm(user);
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    expect(await screen.findByText('Bad credentials')).toBeInTheDocument();

    server.routes['POST /integrations'] = reply(201, { integration: row({ id: 'int-2' }) });
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => {
      expect(screen.queryByText('Connect GitHub')).not.toBeInTheDocument();
    });
    expect(server.to('POST /integrations')).toHaveLength(2);
    expect(server.to('POST /integrations/int-2/start')).toHaveLength(1);
  });

  it('takes an access token for Gmail, as signing in with Google is not available', async () => {
    const { server, user } = open('email', {
      'POST /integrations': reply(201, { integration: row({ id: 'int-2', platform: 'gmail' }) }),
      'POST /integrations/int-2/start': { message: 'Integration started' },
    });
    await user.click(await screen.findByRole('button', { name: 'Connect Gmail' }));
    expect(screen.queryByText('Connect with Google')).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Display Name'), 'My mail');
    await user.type(screen.getByLabelText('Access Token'), 'ya29.x');
    await user.click(screen.getByRole('button', { name: 'Connect' }));

    await waitFor(() => {
      expect(server.to('POST /integrations/int-2/start')).toHaveLength(1);
    });
    expect(server.to('POST /integrations')[0].body).toEqual({
      platform: 'gmail',
      displayName: 'My mail',
      enabled: true,
      config: { accessToken: 'ya29.x' },
    });
  });

  it('shows why the integrations could not be loaded', async () => {
    open('messaging', { 'GET /integrations': reply(503, { error: 'Database not available' }) });
    expect(
      await screen.findByText('Could not load the integrations: Database not available')
    ).toBeInTheDocument();
  });
});

describe('an integration that is there', () => {
  it('shows the message of a refused start and loads the integration again', async () => {
    const { server, user } = open('devops', {
      'GET /integrations': list(row({ status: 'disconnected' })),
      'POST /integrations/int-1/start': reply(400, { error: 'Bad credentials' }),
    });
    await user.click(await screen.findByRole('button', { name: 'Start' }));
    expect(
      await screen.findByText('Could not start the integration: Bad credentials')
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(server.to('GET /integrations')).toHaveLength(2);
    });
  });

  it('shows the result of each test for five seconds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { server } = open('devops', {
      'GET /integrations': list(row()),
      'POST /integrations/int-1/test': { ok: false, message: 'Timed out' },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Test' }));
    expect(await screen.findByText('Timed out')).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(3000));

    server.routes['POST /integrations/int-1/test'] = { ok: true, message: 'Reachable' };
    fireEvent.click(screen.getByRole('button', { name: 'Test' }));
    expect(await screen.findByText('Reachable')).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(screen.getByText('Reachable')).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(screen.queryByText('Reachable')).not.toBeInTheDocument();
  });

  it('replaces a credential and sends the others back masked', async () => {
    const { server, user } = open('devops', {
      'GET /integrations': list(
        row({ config: { personalAccessToken: '[REDACTED]', webhookSecret: '[REDACTED]' } })
      ),
      'PUT /integrations/int-1': { integration: row({ status: 'disconnected' }) },
    });
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const token = screen.getByLabelText('Personal Access Token');
    expect(token).toHaveValue('');
    await user.type(token, 'ghp_new');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(server.to('PUT /integrations/int-1').map((c) => c.body)).toEqual([
        {
          enabled: true,
          config: { personalAccessToken: 'ghp_new', webhookSecret: '[REDACTED]' },
        },
      ]);
    });
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    });
  });

  it('keeps what was typed when saving fails', async () => {
    const message = 'Changing instanceUrl needs the credentials entered again';
    const { user } = open('devops', {
      'GET /integrations': list(
        row({
          platform: 'jira',
          config: { instanceUrl: 'https://a.example', email: 'a@b.c', apiToken: '[REDACTED]' },
        })
      ),
      'PUT /integrations/int-1': reply(400, { error: message }),
    });
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const url = screen.getByLabelText('Instance URL');
    expect(url).toHaveValue('https://a.example');
    await user.clear(url);
    await user.type(url, 'https://b.example');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(url).toHaveValue('https://b.example');
  });
});

describe('OAuth', () => {
  it('says that no provider can be signed in to and offers no Connect', async () => {
    open('oauth', {});
    expect(
      await screen.findByText(/No provider can be signed in to on this server/)
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();
    // The client credentials can be entered for later
    expect(screen.getAllByPlaceholderText('Client ID')).toHaveLength(2);
  });

  it('shows that a token was not refreshed', async () => {
    const error = 'Connecting an account through OAuth is not implemented in this server.';
    const { user } = open('oauth', {
      'GET /auth/oauth/tokens': [
        {
          id: 'tok-1',
          provider: 'google',
          email: 'a@b.c',
          userId: 'u1',
          scopes: 'email',
          expiresAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      'POST /auth/oauth/tokens/tok-1/refresh': reply(501, { error }),
    });
    await user.click(await screen.findByRole('button', { name: 'Refresh Token' }));
    expect(await screen.findByText(`Could not refresh the token: ${error}`)).toBeInTheDocument();
  });
});

describe('ecosystem services', () => {
  const service = {
    id: 'ifran',
    displayName: 'Ifran',
    description: 'Local models',
    url: 'http://127.0.0.1:8420',
    healthUrl: 'http://127.0.0.1:8420/health',
    status: 'disconnected',
    enabled: false,
    lastProbeAt: null,
    lastProbeLatencyMs: null,
    error: null,
    requiredSecrets: [],
    secretsProvisioned: true,
  };

  it('shows why a service could not be enabled', async () => {
    const { user } = open('mcp', {
      'GET /ecosystem/services': { services: [service] },
      'POST /ecosystem/services/ifran/enable': reply(502, {
        error: 'Service ifran is unreachable',
        service,
      }),
    });
    const card = (await screen.findByText('Ifran')).closest<HTMLElement>('.card')!;
    await user.click(within(card).getByRole('checkbox'));
    expect(
      await screen.findByText('Could not enable Ifran: Service ifran is unreachable')
    ).toBeInTheDocument();
  });

  it('shows why a service could not be disabled', async () => {
    const { user } = open('mcp', {
      'GET /ecosystem/services': { services: [{ ...service, enabled: true }] },
      'POST /ecosystem/services/ifran/disable': notImplemented('Not on this server'),
    });
    const card = (await screen.findByText('Ifran')).closest<HTMLElement>('.card')!;
    await user.click(within(card).getByRole('checkbox'));
    expect(
      await screen.findByText('Could not disable Ifran: Not on this server')
    ).toBeInTheDocument();
  });
});
