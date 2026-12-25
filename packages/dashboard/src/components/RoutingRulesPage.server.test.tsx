// @vitest-environment jsdom
/** The page against the answers of crates/sy-core/src/routes/routing_rules.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RoutingRulesPage } from './RoutingRulesPage';
import { mockServer, reply } from '../test/mock-server';

const rule = {
  id: 'r1',
  name: 'Urgent to Ada',
  description: '',
  enabled: true,
  priority: 100,
  triggerPlatforms: ['slack'],
  triggerIntegrationIds: [],
  triggerChatIdPattern: null,
  triggerSenderIdPattern: null,
  triggerKeywordPattern: 'urgent',
  triggerDirection: 'outbound',
  actionType: 'personality',
  actionTargetIntegrationId: null,
  actionTargetChatId: null,
  actionPersonalityId: 'p1',
  actionWebhookUrl: null,
  actionMessageTemplate: null,
  matchCount: 0,
  lastMatchedAt: null,
  createdAt: 1,
  updatedAt: 1,
};

function open(routes: Record<string, unknown>) {
  const server = mockServer({
    'GET /integrations': { integrations: [], total: 0, running: 0 },
    'GET /soul/personalities': { personalities: [{ id: 'p1', name: 'Ada', isActive: false }] },
    'GET /routing-rules': { rules: [rule], total: 1 },
    ...routes,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RoutingRulesPage />
    </QueryClientProvider>
  );
  return { server, user: userEvent.setup() };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('RoutingRulesPage', () => {
  it('does not show a failed request as "no rules yet"', async () => {
    open({ 'GET /routing-rules': reply(503, { error: 'Database not available' }) });
    expect(
      await screen.findByText('Could not load the rules: Database not available')
    ).toBeInTheDocument();
    expect(screen.queryByText(/No routing rules yet/)).not.toBeInTheDocument();
  });

  it('asks for no more rules than a request returns, and says when there are more', async () => {
    const { server } = open({ 'GET /routing-rules': { rules: [rule], total: 3 } });
    expect(await screen.findByText(/2 more rules .* not shown/)).toBeInTheDocument();
    expect(server.to('GET /routing-rules')[0].query.get('limit')).toBe('100');
  });

  it('keeps every condition and the action when a rule is edited', async () => {
    const { server, user } = open({ 'PUT /routing-rules/r1': rule });
    await user.click(await screen.findByTitle('Edit'));
    expect(screen.getByDisplayValue('urgent')).toBeInTheDocument();
    await user.clear(screen.getByDisplayValue('slack'));
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => {
      expect(screen.queryByText('Edit Rule')).not.toBeInTheDocument();
    });
    expect(server.to('PUT /routing-rules/r1')[0].body).toEqual({
      name: 'Urgent to Ada',
      description: '',
      enabled: true,
      priority: 100,
      triggerPlatforms: [],
      triggerIntegrationIds: [],
      triggerChatIdPattern: null,
      triggerSenderIdPattern: null,
      triggerKeywordPattern: 'urgent',
      triggerDirection: 'outbound',
      actionType: 'personality',
      actionTargetIntegrationId: null,
      actionTargetChatId: null,
      actionPersonalityId: 'p1',
      actionWebhookUrl: null,
      actionMessageTemplate: null,
    });
  });

  it('tests a rule in its own direction and shows the reason of the server', async () => {
    const { server, user } = open({
      'POST /routing-rules/r1/test': {
        rule,
        matched: false,
        reason: 'keyword pattern did not match',
      },
    });
    await user.click(await screen.findByTitle('Test'));
    await user.type(screen.getByPlaceholderText('Platform (e.g. slack)'), 'slack');
    await user.type(screen.getByPlaceholderText('Message text'), 'hello');
    // The first one opens the panel
    await user.click(screen.getAllByRole('button', { name: 'Test' })[1]);
    expect(
      await screen.findByText('Rule would NOT match — keyword pattern did not match')
    ).toBeInTheDocument();
    expect(server.to('POST /routing-rules/r1/test')[0].body).toEqual({
      platform: 'slack',
      text: 'hello',
      direction: 'outbound',
    });
  });

  it('shows why a test, a switch and a delete failed', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const gone = reply(404, { error: 'Routing rule not found: r1' });
    const { user } = open({
      'POST /routing-rules/r1/test': gone,
      'PUT /routing-rules/r1': gone,
      'DELETE /routing-rules/r1': gone,
    });
    await user.click(await screen.findByTitle('Disable'));
    expect(
      await screen.findByText('Could not change the rule: Routing rule not found: r1')
    ).toBeInTheDocument();
    await user.click(screen.getByTitle('Delete'));
    expect(
      await screen.findByText('Could not delete the rule: Routing rule not found: r1')
    ).toBeInTheDocument();
    await user.click(screen.getByTitle('Test'));
    await user.type(screen.getByPlaceholderText('Platform (e.g. slack)'), 'slack');
    await user.click(screen.getAllByRole('button', { name: 'Test' })[1]);
    expect(
      await screen.findByText('Could not test the rule: Routing rule not found: r1')
    ).toBeInTheDocument();
  });

  it('does not show the late result of one rule under another', async () => {
    let answer = (_: unknown) => {};
    const { user } = open({
      'GET /routing-rules': { rules: [rule, { ...rule, id: 'r2', name: 'Other' }], total: 2 },
      'POST /routing-rules/r1/test': () => new Promise((resolve) => (answer = resolve)),
      'POST /routing-rules/r2/test': { rule, matched: false, reason: 'disabled' },
    });
    const [first, second] = await screen.findAllByTitle('Test');
    await user.click(first);
    await user.type(screen.getByPlaceholderText('Platform (e.g. slack)'), 'slack');
    await user.click(screen.getByText('Test'));
    await user.click(second);
    await user.click(screen.getByText('Test'));
    const own = await screen.findByText('Rule would NOT match — disabled');
    await act(async () => {
      answer({ rule, matched: true });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(own).toHaveTextContent('Rule would NOT match — disabled');
  });

  it('leaves the form of another rule open when a save is answered late', async () => {
    let answer = (_: unknown) => {};
    const { server, user } = open({
      'GET /routing-rules': { rules: [rule, { ...rule, id: 'r2', name: 'Other' }], total: 2 },
      'PUT /routing-rules/r1': () => new Promise((resolve) => (answer = resolve)),
    });
    await user.click((await screen.findAllByTitle('Edit'))[0]);
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getAllByTitle('Edit')[1]);
    await user.type(screen.getByDisplayValue('Other'), '!');
    answer(rule);
    await waitFor(() => {
      expect(server.to('GET /routing-rules')).toHaveLength(2);
    });
    expect(screen.getByDisplayValue('Other!')).toBeInTheDocument();
  });

  it('says why there is nothing to choose from', async () => {
    const down = reply(503, { error: 'Database not available' });
    const { user } = open({ 'GET /integrations': down, 'GET /soul/personalities': down });
    await user.click(await screen.findByRole('button', { name: 'New Rule' }));
    expect(
      await screen.findByText('Could not load the integrations: Database not available')
    ).toBeInTheDocument();
    await user.selectOptions(
      screen.getByDisplayValue('Forward message to another chat'),
      'personality'
    );
    expect(
      await screen.findByText('Could not load the personalities: Database not available')
    ).toBeInTheDocument();
  });

  it('says that the rules are not applied', async () => {
    open({});
    expect(await screen.findByText(/does not apply them to messages yet/)).toBeInTheDocument();
  });
});
