// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockServer, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';
import { SubAgentsPage } from './SubAgentsPage';

const RESEARCHER = {
  id: 'builtin-researcher',
  name: 'researcher',
  description: 'Finds things out',
  systemPrompt: 'You research.',
  maxTokenBudget: 50000,
  allowedTools: [],
  defaultModel: null,
  isBuiltin: true,
  createdAt: 1,
  updatedAt: 1,
};

/** The answer of POST /agents/delegate. */
const outcome = (status: string, more: object = {}) =>
  reply(201, {
    delegationId: 'd1',
    profile: 'researcher',
    status,
    result: null,
    error: null,
    tokenUsage: { prompt: 0, completion: 0, total: 0 },
    durationMs: 12,
    subDelegations: [],
    ...more,
  });

let server: ReturnType<typeof mockServer>;

beforeEach(() => {
  server = mockServer({
    'GET /security/policy': { allowSubAgents: true, allowSwarms: false },
    'GET /agents/profiles': { profiles: [RESEARCHER] },
    'GET /agents/delegations/active': { delegations: [], total: 0 },
    'GET /agents/delegations': { delegations: [], total: 0 },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function delegate(task: string) {
  await userEvent.click(await screen.findByRole('button', { name: 'Delegate Task' }));
  await userEvent.type(screen.getByPlaceholderText(/^Describe the task/), task);
  await userEvent.click(screen.getByRole('button', { name: 'Delegate' }));
}

describe('delegating a task', () => {
  it('waits for a sub-agent as long as the server lets it work', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    server.routes['POST /agents/delegate'] = outcome('completed', { result: 'Done' });
    renderWithQuery(<SubAgentsPage />);
    await screen.findByText('No active delegations');
    await delegate('Read the paper');
    await waitFor(() => {
      expect(screen.queryByPlaceholderText(/^Describe the task/)).not.toBeInTheDocument();
    });
    expect(server.to('POST /agents/delegate').map((c) => c.body)).toEqual([
      { profile: 'researcher', task: 'Read the paper' },
    ]);
    // Five minutes are the server's default.
    expect(Math.max(...timeout.mock.calls.map(([ms]) => ms))).toBeGreaterThan(300_000);
    // It has ended, so the page turns to where its result is.
    await waitFor(() => {
      expect(server.to('GET /agents/delegations').length).toBeGreaterThan(0);
    });
    expect(screen.queryByText('No active delegations')).not.toBeInTheDocument();
  });

  it('says why the server refused it and keeps the text', async () => {
    server.routes['POST /agents/delegate'] = reply(429, {
      error: 'Too many delegations are running',
    });
    renderWithQuery(<SubAgentsPage />);
    await delegate('Read the paper');
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many delegations are running');
    expect(screen.getByPlaceholderText(/^Describe the task/)).toHaveValue('Read the paper');
  });

  it('shows a delegation that ran and failed as failed', async () => {
    server.routes['POST /agents/delegate'] = outcome('failed', { error: 'No provider is set' });
    renderWithQuery(<SubAgentsPage />);
    await delegate('Read the paper');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Delegation failed: No provider is set'
    );
    expect(screen.getByPlaceholderText(/^Describe the task/)).toHaveValue('Read the paper');
  });
});

describe('profiles', () => {
  const openProfiles = async () =>
    userEvent.click(await screen.findByRole('button', { name: 'Profiles' }));

  it('creates one with its token budget, and says when the name is refused', async () => {
    server.routes['POST /agents/profiles'] = reply(409, {
      error: 'An agent profile with this name already exists',
    });
    renderWithQuery(<SubAgentsPage />);
    await openProfiles();
    await userEvent.click(screen.getByRole('button', { name: 'New Profile' }));
    await userEvent.type(screen.getByPlaceholderText('e.g. reviewer'), 'reviewer');
    await userEvent.type(screen.getByPlaceholderText('You are a...'), 'You review.');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'An agent profile with this name already exists'
    );
    expect(screen.getByPlaceholderText('e.g. reviewer')).toHaveValue('reviewer');
    expect(server.to('POST /agents/profiles')[0].body).toMatchObject({
      name: 'reviewer',
      systemPrompt: 'You review.',
      maxTokenBudget: 50000,
    });
  });

  it('says why one with delegations on record cannot be deleted', async () => {
    server.routes['GET /agents/profiles'] = {
      profiles: [{ ...RESEARCHER, id: 'p2', name: 'coder', isBuiltin: false }],
    };
    server.routes['DELETE /agents/profiles/p2'] = reply(409, {
      error: 'The profile cannot be deleted: there are delegations to it on record',
    });
    renderWithQuery(<SubAgentsPage />);
    await openProfiles();
    await userEvent.click(await screen.findByTitle('Delete profile'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The profile cannot be deleted: there are delegations to it on record'
    );
    expect(screen.getByText('coder')).toBeInTheDocument();
  });

  it('does not say that there are no more skills when the catalog cannot be loaded', async () => {
    server.routes['GET /agents/profiles/builtin-researcher/skills'] = { skills: [] };
    server.routes['GET /marketplace'] = reply(503, { error: 'Database not available' });
    renderWithQuery(<SubAgentsPage />);
    await openProfiles();
    await userEvent.click(await screen.findByRole('button', { name: /^Skills/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Add skill' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(screen.queryByText('No more skills available')).not.toBeInTheDocument();
  });

  it('lists, adds and removes the skills of a profile', async () => {
    const linter = { id: 'm1', name: 'Linter' };
    let skills: object[] = [];
    const path = '/agents/profiles/builtin-researcher/skills';
    server.routes[`GET ${path}`] = () => ({ skills });
    server.routes['GET /marketplace'] = { skills: [linter], total: 1 };
    server.routes[`POST ${path}`] = () => {
      skills = [linter];
      return reply(201, { skill: linter });
    };
    server.routes[`DELETE ${path}/m1`] = () => {
      skills = [];
      return reply(204);
    };
    renderWithQuery(<SubAgentsPage />);
    await openProfiles();
    await userEvent.click(await screen.findByRole('button', { name: /^Skills/ }));
    await screen.findByText('No skills installed');
    await userEvent.click(screen.getByRole('button', { name: 'Add skill' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Linter' }));
    expect(await screen.findByText('Skills (1)')).toBeInTheDocument();
    expect(server.to(`POST ${path}`)[0].body).toEqual({ skillId: 'm1' });
    await userEvent.click(screen.getByTitle('Remove skill'));
    expect(await screen.findByText('No skills installed')).toBeInTheDocument();
  });
});

it('shows a failed load instead of "nothing there"', async () => {
  server.routes['GET /agents/delegations/active'] = reply(500, { error: 'Internal error' });
  server.routes['GET /agents/delegations'] = reply(500, { error: 'Internal error' });
  renderWithQuery(<SubAgentsPage />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Internal error');
  expect(screen.queryByText('No active delegations')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'History' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Internal error');
  expect(screen.queryByText('No delegations found')).not.toBeInTheDocument();
});

it('says that the policy is not known instead of "not enabled"', async () => {
  server.routes['GET /security/policy'] = reply(503, { error: 'Database not available' });
  renderWithQuery(<SubAgentsPage />);
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Could not load the security policy: Database not available'
  );
  expect(screen.queryByText('Delegation Not Enabled')).not.toBeInTheDocument();
});

const done = {
  id: 'd1',
  parentDelegationId: null,
  profileId: RESEARCHER.id,
  profileName: 'researcher',
  task: 'Look it up',
  status: 'completed',
  result: null,
  error: null,
  depth: 0,
  tokensUsedPrompt: 1,
  tokensUsedCompletion: 1,
  createdAt: 1,
  startedAt: 1,
  completedAt: 2,
};

it('asks for the history again only while a delegation is running', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  server.routes['GET /agents/delegations'] = {
    delegations: [{ ...done, status: 'running', completedAt: null }],
    total: 1,
  };
  renderWithQuery(<SubAgentsPage />);
  await user.click(await screen.findByRole('button', { name: 'History' }));
  await screen.findByText('running');
  server.routes['GET /agents/delegations'] = { delegations: [done], total: 1 };
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(await screen.findByText('completed')).toBeInTheDocument();
  const asked = server.to('GET /agents/delegations').length;
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(server.to('GET /agents/delegations')).toHaveLength(asked);
});

it('shows the tool calls among the messages of a delegation', async () => {
  const message = { delegationId: 'd1', toolCalls: null, toolResult: null, tokenCount: 1 };
  server.routes['GET /agents/delegations'] = { delegations: [done], total: 1 };
  server.routes['GET /agents/delegations/d1/messages'] = {
    messages: [
      { ...message, id: 'm1', role: 'user', content: 'Look it up', createdAt: 1 },
      {
        ...message,
        id: 'm2',
        role: 'assistant',
        content: null,
        toolCalls: [{ name: 'web_search' }],
        createdAt: 2,
      },
      { ...message, id: 'm3', role: 'tool', content: null, toolResult: { hits: 3 }, createdAt: 3 },
    ],
  };
  renderWithQuery(<SubAgentsPage />);
  await userEvent.click(await screen.findByRole('button', { name: 'History' }));
  await userEvent.click(await screen.findByText('Look it up'));
  expect(await screen.findByText('Conversation (3 messages)')).toBeInTheDocument();
  expect(screen.getByText('[{"name":"web_search"}]')).toBeInTheDocument();
  expect(screen.getByText('{"hits":3}')).toBeInTheDocument();
});

it('loads the messages again once the delegation has ended', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const message = {
    delegationId: 'd1',
    role: 'user',
    toolCalls: null,
    toolResult: null,
    tokenCount: 1,
    createdAt: 1,
  };
  const path = 'GET /agents/delegations/d1/messages';
  server.routes['GET /agents/delegations'] = {
    delegations: [{ ...done, status: 'running', completedAt: null }],
    total: 1,
  };
  server.routes[path] = { messages: [{ ...message, id: 'm1', content: 'Look it up' }] };
  renderWithQuery(<SubAgentsPage />);
  await user.click(await screen.findByRole('button', { name: 'History' }));
  await user.click(await screen.findByText('Look it up'));
  await screen.findByText('Conversation (1 messages)');
  server.routes['GET /agents/delegations'] = { delegations: [done], total: 1 };
  server.routes[path] = {
    messages: [
      { ...message, id: 'm1', content: 'Look it up' },
      { ...message, id: 'm2', role: 'assistant', content: 'It is 42' },
    ],
  };
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(await screen.findByText('It is 42')).toBeInTheDocument();
});

it('cancels a delegation, which the server answers without a body', async () => {
  const active = {
    delegationId: 'd1',
    profileId: RESEARCHER.id,
    profileName: 'researcher',
    task: 'Look it up',
    status: 'running',
    depth: 0,
    tokensUsed: 1,
    tokenBudget: 10,
    startedAt: 1,
    elapsedMs: 1,
  };
  server.routes['GET /agents/delegations/active'] = { delegations: [active] };
  server.routes['POST /agents/delegations/d1/cancel'] = () => {
    server.routes['GET /agents/delegations/active'] = { delegations: [] };
    return reply(204);
  };
  renderWithQuery(<SubAgentsPage />);
  await userEvent.click(await screen.findByTitle('Cancel delegation'));
  expect(await screen.findByText('No active delegations')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('says why the messages and the tree of a delegation cannot be shown', async () => {
  server.routes['GET /agents/delegations'] = { delegations: [done], total: 1 };
  server.routes['GET /agents/delegations/d1/messages'] = reply(500, { error: 'No messages table' });
  server.routes['GET /agents/delegations/d1'] = reply(404, { error: 'Delegation not found' });
  renderWithQuery(<SubAgentsPage />);
  await userEvent.click(await screen.findByRole('button', { name: 'History' }));
  await userEvent.click(await screen.findByText('Look it up'));
  expect(await screen.findByText('No messages table')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Show Execution Tree' }));
  expect(await screen.findByText('Delegation not found')).toBeInTheDocument();
  expect(screen.queryByText('No sub-delegations found.')).not.toBeInTheDocument();
});

it('does not take a second task while one is running', async () => {
  server.routes['POST /agents/delegate'] = () => new Promise(() => {});
  renderWithQuery(<SubAgentsPage />);
  await delegate('Find the reason');
  const toggle = screen.getByRole('button', { name: 'Delegate Task' });
  await userEvent.click(toggle);
  await userEvent.click(toggle);
  await screen.findByPlaceholderText(/^Describe the task/);
  expect(screen.queryByRole('button', { name: 'Delegate' })).not.toBeInTheDocument();
  expect(server.to('POST /agents/delegate')).toHaveLength(1);
});
