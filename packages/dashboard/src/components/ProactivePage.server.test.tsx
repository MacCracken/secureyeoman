// @vitest-environment jsdom
/** The page against the answers of crates/sy-core/src/routes/proactive.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ProactivePage } from './ProactivePage';
import { mockServer, reply } from '../test/mock-server';

const trigger = {
  id: 't1',
  name: 'Morning mail',
  description: null,
  enabled: false,
  type: 'schedule',
  condition: { type: 'schedule', cron: '0 9 * * *', timezone: 'UTC' },
  action: { type: 'message', content: 'Hello' },
  approvalMode: 'suggest',
  cooldownMs: 0,
  limitPerDay: 0,
  builtin: false,
  createdAt: 1,
  updatedAt: 1,
};
const suggestion = {
  id: 's1',
  triggerId: 't1',
  triggerName: 'Morning mail',
  action: { type: 'message', content: 'Hello' },
  status: 'pending',
  suggestedAt: 1,
  expiresAt: 2,
};
const down = reply(503, { error: 'Database not available' });

async function open(tab: string, routes: Record<string, unknown>, staleTime = 0) {
  const server = mockServer({
    'GET /security/policy': { allowProactive: true },
    'GET /proactive/status': {
      initialized: false,
      enabled: false,
      triggers: { total: 1, enabled: 0, byType: { schedule: 1, event: 0 } },
      suggestions: { pending: 1 },
      patterns: { detected: 0 },
    },
    'GET /proactive/triggers': { triggers: [trigger], total: 1 },
    'GET /proactive/triggers/builtin': { triggers: [], total: 0 },
    'GET /proactive/suggestions': { suggestions: [suggestion], total: 1 },
    'GET /proactive/patterns': { patterns: [] },
    ...routes,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime } } });
  render(
    <QueryClientProvider client={client}>
      <ProactivePage />
    </QueryClientProvider>
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: tab }));
  return { server, user };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ProactivePage', () => {
  // The server answers 501 to creating, enabling and testing a trigger, whatever it is asked.
  it('says that no trigger runs, and offers only what the server does', async () => {
    await open('Triggers', {});
    expect(await screen.findByText('Morning mail')).toBeInTheDocument();
    expect(screen.getByText(/This server does not run triggers yet/)).toBeInTheDocument();
    expect(screen.getByTitle('Delete')).toBeInTheDocument();
    for (const name of [/new trigger/i, 'Enable', 'Test trigger']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
  });

  it('disables and deletes a trigger', async () => {
    const { server, user } = await open('Triggers', {
      'GET /proactive/triggers': { triggers: [{ ...trigger, enabled: true }], total: 1 },
      'POST /proactive/triggers/t1/disable': trigger,
      'DELETE /proactive/triggers/t1': reply(204),
    });
    const disable = await screen.findByTitle('Disable');
    server.routes['GET /proactive/triggers'] = { triggers: [trigger], total: 1 };
    await user.click(disable);
    await waitFor(() => {
      expect(screen.queryByTitle('Disable')).not.toBeInTheDocument();
    });
    expect(screen.getByText('Morning mail')).toBeInTheDocument();
    server.routes['GET /proactive/triggers'] = { triggers: [], total: 0 };
    await user.click(screen.getByTitle('Delete'));
    expect(await screen.findByText('No triggers configured.')).toBeInTheDocument();
  });

  it('offers no approval, which the server always refuses, and dismisses a suggestion', async () => {
    const { server, user } = await open('Suggestions', {
      'POST /proactive/suggestions/s1/dismiss': { success: true },
    });
    expect(await screen.findByText('Morning mail')).toBeInTheDocument();
    expect(screen.queryByTitle('Approve')).not.toBeInTheDocument();
    server.routes['GET /proactive/suggestions'] = { suggestions: [], total: 0 };
    await user.click(screen.getByTitle('Dismiss'));
    await waitFor(() => {
      expect(screen.queryByText('Morning mail')).not.toBeInTheDocument();
    });
  });

  it('marks the built-in triggers that are on', async () => {
    await open('Overview', {
      'GET /proactive/triggers/builtin': {
        triggers: [{ ...trigger, id: 'dailyStandup', builtin: true, enabled: true }],
        total: 1,
      },
    });
    expect(await screen.findByText('active')).toBeInTheDocument();
  });

  it('shows in the overview at once what was disabled or dismissed', async () => {
    const builtin = { ...trigger, id: 'dailyStandup', builtin: true, enabled: true };
    const status = (enabled: number, pending: number) => ({
      triggers: { total: 1, enabled, byType: { schedule: 1, event: 0 } },
      suggestions: { pending },
      patterns: { detected: 0 },
    });
    // As in the app: what was loaded counts as current for a while
    const { server, user } = await open(
      'Overview',
      {
        'GET /proactive/status': status(7, 8),
        'GET /proactive/triggers': { triggers: [builtin], total: 1 },
        'GET /proactive/triggers/builtin': { triggers: [builtin], total: 1 },
        'POST /proactive/triggers/dailyStandup/disable': { ...builtin, enabled: false },
        'POST /proactive/suggestions/s1/dismiss': { success: true },
      },
      30_000
    );
    expect(await screen.findByText('active')).toBeInTheDocument();
    expect(await screen.findByText('7')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Triggers' }));
    const disable = await screen.findByTitle('Disable');
    const off = { triggers: [{ ...builtin, enabled: false }], total: 1 };
    server.routes['GET /proactive/triggers'] = off;
    server.routes['GET /proactive/triggers/builtin'] = off;
    server.routes['GET /proactive/status'] = status(5, 8);
    await user.click(disable);
    await waitFor(() => {
      expect(screen.queryByTitle('Disable')).not.toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: 'Overview' }));
    expect(await screen.findByText('5')).toBeInTheDocument();
    expect(screen.queryByText('active')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Suggestions' }));
    const dismiss = await screen.findByTitle('Dismiss');
    server.routes['GET /proactive/status'] = status(5, 3);
    server.routes['GET /proactive/suggestions'] = { suggestions: [], total: 0 };
    await user.click(dismiss);
    await screen.findByText('No suggestions pending.');
    await user.click(screen.getByRole('button', { name: 'Overview' }));
    expect(await screen.findByText('3')).toBeInTheDocument();
  });

  it.each([
    ['Triggers', 'GET /proactive/triggers', 'Could not load the triggers'],
    ['Suggestions', 'GET /proactive/suggestions', 'Could not load the suggestions'],
    ['Patterns', 'GET /proactive/patterns', 'Could not load the patterns'],
    ['Overview', 'GET /proactive/status', 'Could not load the state of the triggers'],
    ['Overview', 'GET /proactive/triggers/builtin', 'Could not load the state of the triggers'],
  ])('does not show a failed request as empty: %s, %s', async (tab, route, message) => {
    await open(tab, { [route]: down });
    expect(await screen.findByText(`${message}: Database not available`)).toBeInTheDocument();
    expect(screen.queryByText(/^No /)).not.toBeInTheDocument();
  });
});
