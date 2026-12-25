// @vitest-environment jsdom
/** The tab against the answers of crates/sy-core/src/routes/alerts.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AlertRulesTab } from './AlertRulesTab';
import { mockServer, reply } from '../../test/mock-server';

const rule = {
  id: 'r1',
  name: 'High load',
  description: 'old',
  metricPath: 'cpu.load',
  operator: 'gt',
  threshold: 0.9,
  channels: [],
  enabled: false,
  cooldownSeconds: 300,
  lastFiredAt: null,
  createdAt: 1,
  updatedAt: 1,
};

function open(routes: Record<string, unknown>) {
  const server = mockServer({
    'GET /alerts/rules': { rules: [rule], total: 1 },
    ...routes,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AlertRulesTab />
    </QueryClientProvider>
  );
  return { server, user: userEvent.setup() };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('AlertRulesTab', () => {
  it('offers nothing that the server always refuses', async () => {
    const { server, user } = open({
      'GET /alerts/rules': {
        rules: [rule, { ...rule, id: 'r2', name: 'Low disk', enabled: true }],
        total: 2,
      },
      'PATCH /alerts/rules/r2': { rule: { ...rule, id: 'r2', name: 'Low disk' } },
    });
    expect(await screen.findByText(/does not evaluate alert rules yet/)).toBeInTheDocument();
    expect(await screen.findByText('Disabled')).toBeInTheDocument();
    expect(screen.queryByTitle('Enable')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Test-fire')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /New rule/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /From template/ })).not.toBeInTheDocument();

    server.routes['GET /alerts/rules'] = { rules: [rule], total: 1 };
    await user.click(screen.getByTitle('Disable'));
    await waitFor(() => {
      expect(screen.queryByTitle('Disable')).not.toBeInTheDocument();
    });
    expect(server.to('PATCH /alerts/rules/r2')[0].body).toEqual({ enabled: false });
  });

  it('says in the form why a rule was not changed, and keeps the form', async () => {
    const { user } = open({
      'PATCH /alerts/rules/r1': reply(503, { error: 'Database not available' }),
    });
    await screen.findByText('High load');
    await user.click(screen.getAllByRole('button')[0]);
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    await user.type(screen.getByDisplayValue('High load'), '!');
    await user.click(screen.getByRole('button', { name: 'Save rule' }));
    expect(
      await screen.findByText('Could not save the rule: Database not available')
    ).toBeInTheDocument();
    expect(screen.getByDisplayValue('High load!')).toBeInTheDocument();
  });

  it('changes a rule, also to no description, and deletes it', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { server, user } = open({
      'PATCH /alerts/rules/r1': { rule: { ...rule, description: '' } },
      'DELETE /alerts/rules/r1': reply(204),
    });
    await screen.findByText('High load');
    await user.click(screen.getAllByRole('button')[0]);
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    await user.clear(screen.getByPlaceholderText('Optional description'));
    await user.click(screen.getByRole('button', { name: 'Save rule' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Save rule' })).not.toBeInTheDocument();
    });
    expect(server.to('PATCH /alerts/rules/r1')[0].body).toEqual({
      name: 'High load',
      description: '',
      metricPath: 'cpu.load',
      operator: 'gt',
      threshold: 0.9,
      cooldownSeconds: 300,
      channels: [],
    });

    server.routes['GET /alerts/rules'] = { rules: [], total: 0 };
    await user.click(screen.getByTitle('Delete'));
    expect(await screen.findByText('No alert rules yet.')).toBeInTheDocument();
    expect(server.to('DELETE /alerts/rules/r1')).toHaveLength(1);
  });

  it('leaves the next rule open for editing when a save is answered late', async () => {
    let answer = (_: unknown) => {};
    const { server, user } = open({
      'GET /alerts/rules': { rules: [rule, { ...rule, id: 'r2', name: 'Low disk' }], total: 2 },
      'PATCH /alerts/rules/r1': () => new Promise((resolve) => (answer = resolve)),
    });
    const edit = async (name: string) => {
      const row = (await screen.findByText(name)).closest('.border')!;
      await user.click(row.querySelector('button')!);
      await user.click(screen.getByRole('button', { name: 'Edit' }));
    };
    await edit('High load');
    await user.click(screen.getByRole('button', { name: 'Save rule' }));
    await edit('Low disk');
    await user.type(screen.getByDisplayValue('Low disk'), '!');
    answer({ rule });
    await waitFor(() => {
      expect(server.to('GET /alerts/rules')).toHaveLength(2);
    });
    expect(screen.getByDisplayValue('Low disk!')).toBeInTheDocument();
  });

  it('shows why the rules could not be loaded', async () => {
    open({ 'GET /alerts/rules': reply(503, { error: 'Database not available' }) });
    expect(
      await screen.findByText('Failed to load alert rules: Database not available')
    ).toBeInTheDocument();
  });
});
