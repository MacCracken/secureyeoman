// @vitest-environment jsdom
/** The page against the answers of crates/sy-core/src/routes/extensions.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ExtensionsPage } from './ExtensionsPage';
import { mockServer, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';

const extension = {
  id: 'x1',
  name: 'Logger',
  version: '1.0.0',
  hooks: [],
  enabled: true,
  createdAt: 1_760_000_000_000,
};
const hook = {
  id: 'h1',
  extensionId: 'x1',
  hookPoint: 'task:after-create',
  semantics: 'veto',
  priority: 5,
  enabled: true,
  createdAt: 1_760_000_000_000,
};
const webhook = {
  id: 'w1',
  url: 'https://example.com/hook',
  hookPoints: ['task:after-create'],
  hasSecret: true,
  enabled: true,
  createdAt: 1_760_000_000_000,
};
const unavailable = reply(503, { error: 'Database not available' });

async function open(tab: string, routes: Record<string, unknown>) {
  const server = mockServer({
    'GET /extensions/config': { config: { enabled: false } },
    'GET /security/policy': { allowExtensions: true },
    'GET /extensions': { extensions: [extension] },
    'GET /extensions/hooks': { hooks: [] },
    'GET /extensions/webhooks': { webhooks: [] },
    'GET /extensions/hooks/log': { entries: [] },
    ...routes,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ExtensionsPage />
    </QueryClientProvider>
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: tab }));
  return { server, user };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ExtensionsPage', () => {
  it('does not say that extensions are turned off before that is known', async () => {
    let answer = (_policy: unknown) => {};
    mockServer({
      'GET /extensions/config': { config: { enabled: false } },
      'GET /security/policy': () => new Promise((resolve) => (answer = resolve)),
    });
    renderWithQuery(<ExtensionsPage />);
    expect(await screen.findByRole('status', { name: 'Loading' })).toBeInTheDocument();
    expect(screen.queryByText('Extensions Not Enabled')).not.toBeInTheDocument();
    answer({ allowExtensions: false });
    expect(await screen.findByText('Extensions Not Enabled')).toBeInTheDocument();
  });

  it('registers a hook with a semantics the server knows', async () => {
    const { server, user } = await open('Hooks', {
      'POST /extensions/hooks': reply(201, { hookId: 'h1', hook }),
    });
    await user.click(await screen.findByRole('button', { name: 'Register Hook' }));
    const [extensionSelect, semantics] = screen.getAllByRole('combobox');
    await user.selectOptions(extensionSelect, 'x1');
    await user.type(screen.getByPlaceholderText(/pre-chat, post-task/), 'task:after-create');
    expect([...semantics.querySelectorAll('option')].map((o) => o.value)).toEqual([
      'observe',
      'transform',
      'veto',
    ]);
    await user.selectOptions(semantics, 'veto');
    server.routes['GET /extensions/hooks'] = { hooks: [hook] };
    await user.click(screen.getByRole('button', { name: 'Register' }));
    expect(await screen.findByText('task:after-create')).toBeInTheDocument();
    expect(server.to('POST /extensions/hooks')[0].body).toEqual({
      extensionId: 'x1',
      hookPoint: 'task:after-create',
      semantics: 'veto',
      priority: 10,
    });
  });

  it('registers and removes a webhook', async () => {
    const { server, user } = await open('Webhooks', {
      'POST /extensions/webhooks': reply(400, { error: 'url must be an http or https URL' }),
      'DELETE /extensions/webhooks/w1': reply(204),
    });
    await user.click(await screen.findByRole('button', { name: 'Register Webhook' }));
    await user.type(screen.getByPlaceholderText('https://example.com/webhook'), webhook.url);
    await user.type(screen.getByPlaceholderText(/pre-chat, post-task/), 'task:after-create');
    await user.click(screen.getByRole('button', { name: 'Register' }));
    expect(await screen.findByText('url must be an http or https URL')).toBeInTheDocument();

    server.routes['POST /extensions/webhooks'] = reply(201, { webhook });
    server.routes['GET /extensions/webhooks'] = { webhooks: [webhook] };
    await user.click(screen.getByRole('button', { name: 'Register' }));
    expect(await screen.findByText(webhook.url)).toBeInTheDocument();
    expect(server.to('POST /extensions/webhooks')[1].body).toEqual({
      url: webhook.url,
      hookPoints: ['task:after-create'],
      enabled: true,
    });

    server.routes['GET /extensions/webhooks'] = { webhooks: [] };
    await user.click(screen.getByLabelText('Remove webhook'));
    expect(await screen.findByText('No webhooks registered')).toBeInTheDocument();
    expect(server.to('DELETE /extensions/webhooks/w1')).toHaveLength(1);
  });

  it.each([
    ['Extensions', 'GET /extensions', 'extensions'],
    ['Hooks', 'GET /extensions/hooks', 'hooks'],
    ['Webhooks', 'GET /extensions/webhooks', 'webhooks'],
  ])('does not show a failed request as an empty list: %s', async (tab, route, what) => {
    await open(tab, { [route]: unavailable });
    expect(
      await screen.findByText(`Could not load the ${what}: Database not available`)
    ).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(`^No ${what} registered`))).not.toBeInTheDocument();
  });

  it('shows why an extension could not be removed', async () => {
    const { user } = await open('Extensions', {
      'DELETE /extensions/x1': reply(404, { error: 'Extension not found' }),
    });
    await user.click(await screen.findByLabelText('Remove extension'));
    expect(
      await screen.findByText('Could not remove the extension: Extension not found')
    ).toBeInTheDocument();
  });

  // The server answers 501 to a hook test and to a search, whatever it is asked.
  it('says that nothing is run or searched, and offers neither', async () => {
    await open('Debugger', {});
    expect(screen.getByText(/does not run them yet/)).toBeInTheDocument();
    expect(await screen.findByText('Execution Log')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Fire Test' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Discover' })).not.toBeInTheDocument();
  });
});
