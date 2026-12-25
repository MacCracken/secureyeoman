// @vitest-environment jsdom
/** The switches of the own MCP service against the answers of crates/sy-core/src/routes/mcp.rs. */
import { afterEach, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConnectionsPage } from '../ConnectionsPage';
import { mockServer, reply, type ServerCall } from '../../test/mock-server';

const tool = (name: string) => ({
  name,
  description: '',
  inputSchema: {},
  serverId: 'local',
  serverName: 'YEOMAN MCP',
});

async function open(routes: Record<string, unknown> = {}) {
  let config: object = { exposeWeb: false, exposeWebScraping: true, exposeWebSearch: true };
  const server = mockServer({
    'GET /integrations': { integrations: [], total: 0, running: 0 },
    'GET /integrations/platforms': { platforms: [] },
    'GET /security/policy': { allowNetBoxWrite: false },
    'GET /auth/api-keys': { keys: [{ id: 'k1', name: 'YEOMAN MCP', prefix: 'sck_1' }] },
    'GET /ecosystem/services': { services: [] },
    'GET /mcp/servers': {
      servers: [{ id: 'local', name: 'YEOMAN MCP', transport: 'stdio', args: [], enabled: true }],
      total: 1,
    },
    'GET /mcp/tools': { tools: [], total: 0 },
    'GET /mcp/config': () => config,
    'PATCH /mcp/config': ({ body }: ServerCall) => (config = { ...config, ...(body as object) }),
    ...routes,
  });
  show();
  await userEvent.click(await screen.findByText('YEOMAN MCP'));
  return server;
}

function show() {
  render(
    <MemoryRouter initialEntries={['/mcp']}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ConnectionsPage />
      </QueryClientProvider>
    </MemoryRouter>
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  ['Agnostic QA', 'exposeAgnosticTools'],
  ['AGNOS Runtime', 'exposeAgnosTools'],
  ['BullShift Trading', 'exposeBullshiftTools'],
  ['Photisnadi Tasks', 'exposePhotisnadiTools'],
  ['Ifran LLM', 'exposeIfranTools'],
  ['Delta Forge', 'exposeDeltaTools'],
  ['Edge Fleet', 'exposeEdgeTools'],
  ['Voice & Speech', 'exposeVoiceTools'],
  ['Shruti Audio', 'exposeShrutiTools'],
])('switches %s on', async (label, key) => {
  const server = await open();
  const checkbox = await screen.findByRole('checkbox', { name: new RegExp(`^${label}`) });
  expect(checkbox).not.toBeChecked();
  await userEvent.click(checkbox);
  await waitFor(() => {
    expect(checkbox).toBeChecked();
  });
  expect(server.to('PATCH /mcp/config').map((c) => c.body)).toEqual([{ [key]: true }]);
});

it('switches web search off once web tools are on', async () => {
  const server = await open();
  const search = await screen.findByRole('checkbox', { name: /^Web Search/ });
  expect(search).toBeDisabled();
  await userEvent.click(screen.getByRole('checkbox', { name: 'Web Tools' }));
  await waitFor(() => {
    expect(search).toBeEnabled();
  });
  await userEvent.click(search);
  await waitFor(() => {
    expect(search).not.toBeChecked();
  });
  expect(server.to('PATCH /mcp/config').map((c) => c.body)).toEqual([
    { exposeWeb: true },
    { exposeWebSearch: false },
  ]);
});

it('counts the tools that the server says are on', async () => {
  // `github_pr_*` runs the gh program, which "Git & GitHub" switches, not "GitHub"
  await open({
    'GET /mcp/config': { exposeGit: true, exposeGithub: false },
    'GET /mcp/tools': { tools: [tool('git_status'), tool('github_pr_list')], total: 2 },
  });
  expect((await screen.findAllByText('2 tools')).length).toBeGreaterThan(0);
  expect(screen.queryByText('1 tools')).not.toBeInTheDocument();
});

it('says why there are no switches and no tools', async () => {
  await open({
    'GET /mcp/config': reply(503, { error: 'Database not available' }),
    'GET /mcp/tools': reply(500, { error: 'Tools are out' }),
  });
  expect(
    await screen.findByText('Could not load the feature toggles: Database not available')
  ).toBeInTheDocument();
  expect(
    await screen.findByText('Could not load the MCP tools: Tools are out')
  ).toBeInTheDocument();
});

it.each([
  ['Remote Desktop Control', 'exposeDesktopControl'],
  ['Terminal', 'exposeTerminal'],
  ['Twingate Zero-Trust Tunnel', 'exposeTwingateTools'],
  ['Organizational Intent Access', 'exposeOrgIntentTools'],
])('has no switch for %s, whose tools the MCP service withholds', async (label, key) => {
  await open({
    'GET /mcp/config': { [key]: true },
    'GET /security/policy': { allowTwingate: true, allowDesktopControl: true },
  });
  expect(await screen.findByText(/does not offer its terminal, desktop/)).toBeInTheDocument();
  expect(screen.queryByText(label)).not.toBeInTheDocument();
});

it('does not take a policy that it could not load for one that forbids', async () => {
  await open({
    'GET /mcp/config': { exposeNetworkTools: true },
    'GET /security/policy': reply(503, { error: 'Database not available' }),
  });
  expect(
    await screen.findByText('Could not load the security policy: Database not available')
  ).toBeInTheDocument();
  expect(await screen.findByRole('checkbox', { name: 'Network Tools' })).toBeDisabled();
  expect(screen.queryByText('Enable in Security Settings first')).not.toBeInTheDocument();
  // Its state is part of the policy: a click could only guess
  expect(screen.getByRole('checkbox', { name: 'NetBox Write' })).toBeDisabled();
});

it('does not say that there are no servers when they could not be loaded', async () => {
  mockServer({ 'GET /mcp/servers': reply(503, { error: 'Database not available' }) });
  show();
  expect(
    await screen.findByText('Could not load the MCP servers: Database not available')
  ).toBeInTheDocument();
  expect(screen.queryByText(/No MCP servers configured/)).not.toBeInTheDocument();
  expect(screen.queryByText(/0 configured/)).not.toBeInTheDocument();
});

it('says why there are no keys, and why a key was not made or revoked', async () => {
  const server = await open({
    'POST /auth/api-keys': reply(403, { error: 'You may not create keys' }),
    'DELETE /auth/api-keys/k1': reply(403, { error: 'You may not revoke keys' }),
  });
  await userEvent.click(await screen.findByTitle('Generate new token'));
  expect(
    await screen.findByText('Could not generate a key: You may not create keys')
  ).toBeInTheDocument();
  await userEvent.click(screen.getByTitle('Revoke key'));
  expect(
    await screen.findByText('Could not revoke the key: You may not revoke keys')
  ).toBeInTheDocument();
  expect(server.to('POST /auth/api-keys')).toHaveLength(1);
});

it('does not make a key when the keys could not be loaded', async () => {
  const server = await open({
    'GET /auth/api-keys': reply(500, { error: 'Keys are out' }),
  });
  expect(await screen.findByText('Could not load the keys: Keys are out')).toBeInTheDocument();
  expect(server.to('POST /auth/api-keys')).toEqual([]);
});

it('says why NetBox Write was not changed', async () => {
  await open({
    'GET /mcp/config': { exposeNetworkTools: true },
    'PATCH /security/policy': reply(403, { error: 'Only an administrator may change the policy' }),
  });
  await userEvent.click(await screen.findByRole('checkbox', { name: 'NetBox Write' }));
  expect(
    await screen.findByText(
      'Could not change NetBox Write: Only an administrator may change the policy'
    )
  ).toBeInTheDocument();
});
