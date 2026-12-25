// @vitest-environment jsdom
/** The panel against the answers of crates/sy-core/src/routes/users.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NotificationPrefsPanel } from './NotificationPrefsPanel';
import { mockServer, reply } from '../test/mock-server';

const pref = {
  id: 'np-1',
  channel: 'telegram',
  chatId: '@walk',
  integrationId: null,
  minLevel: 'info',
  quietHoursStart: null,
  quietHoursEnd: null,
  enabled: true,
};

function open(routes: Record<string, unknown>) {
  mockServer({ 'GET /users/me/notification-prefs': { prefs: [] }, ...routes });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <NotificationPrefsPanel />
    </QueryClientProvider>
  );
  return userEvent.setup();
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('NotificationPrefsPanel', () => {
  it('says why a channel was not added, and keeps what was typed', async () => {
    const user = open({
      'POST /users/me/notification-prefs': reply(409, {
        error: 'No user account exists for this principal',
      }),
    });
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await user.type(screen.getByPlaceholderText('@channelusername or -100...'), '@walk');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not add the channel: No user account exists for this principal'
    );
    expect(screen.getByDisplayValue('@walk')).toBeInTheDocument();
  });

  it('says why a channel was not changed or deleted', async () => {
    const down = reply(503, { error: 'Database not available' });
    const user = open({
      'GET /users/me/notification-prefs': { prefs: [pref] },
      'PUT /users/me/notification-prefs/np-1': down,
      'DELETE /users/me/notification-prefs/np-1': down,
    });
    await user.click(await screen.findByTitle('Disable'));
    expect(
      await screen.findByText('Could not change the channel: Database not available')
    ).toBeInTheDocument();
    await user.click(screen.getByTitle('Delete'));
    expect(
      await screen.findByText('Could not delete the channel: Database not available')
    ).toBeInTheDocument();
  });

  it('does not show a failed request as "no channels"', async () => {
    open({
      'GET /users/me/notification-prefs': reply(503, { error: 'Database not available' }),
    });
    expect(
      await screen.findByText('Could not load the channels: Database not available')
    ).toBeInTheDocument();
    expect(screen.queryByText(/No notification channels configured/)).not.toBeInTheDocument();
  });
});
