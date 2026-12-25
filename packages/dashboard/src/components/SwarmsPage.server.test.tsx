// @vitest-environment jsdom
/** The swarms page against the answers of crates/sy-core/src/routes/agent_runs.rs. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockServer, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';
import { SwarmsPage } from './SwarmsPage';

const template = (name: string) => ({
  id: `t-${name}`,
  name,
  description: '',
  strategy: 'sequential',
  roles: [{ role: 'reviewer', profileName: 'reviewer', description: '' }],
  coordinatorProfile: null,
  isBuiltin: false,
  createdAt: 1,
});

/** A run as the list has it. */
const run = (status: string, more: object = {}) => ({
  id: 'r1',
  templateId: 't-review',
  templateName: 'review',
  task: 'Read the code',
  context: null,
  status,
  strategy: 'sequential',
  result: null,
  error: null,
  tokenBudget: 500000,
  tokensUsedPrompt: 0,
  tokensUsedCompletion: 0,
  createdAt: 1,
  startedAt: 1,
  completedAt: null,
  initiatedBy: null,
  ...more,
});

let server: ReturnType<typeof mockServer>;

beforeEach(() => {
  server = mockServer({
    'GET /agents/swarms/templates': { templates: [template('review')], total: 1 },
    'GET /agents/swarms': { runs: [], total: 0 },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const show = () => {
  renderWithQuery(<SwarmsPage allowSubAgents />);
  return userEvent.setup();
};

describe('the templates', () => {
  it('and the runs say why they are not there', async () => {
    server.routes['GET /agents/swarms/templates'] = reply(503, { error: 'Templates are out' });
    server.routes['GET /agents/swarms'] = reply(503, { error: 'Runs are out' });
    show();
    expect(await screen.findByText('Templates are out')).toBeInTheDocument();
    expect(await screen.findByText('Runs are out')).toBeInTheDocument();
    expect(screen.queryByText('No swarm runs yet')).not.toBeInTheDocument();
  });

  it('keep what was typed when the name is taken', async () => {
    server.routes['POST /agents/swarms/templates'] = reply(409, {
      error: 'A template named "review" already exists',
    });
    const user = show();
    await user.click(await screen.findByText('New Template'));
    const name = screen.getByPlaceholderText('e.g. review-and-deploy');
    await user.type(name, 'review');
    await user.type(screen.getByPlaceholderText('role (e.g. reviewer)'), 'reviewer');
    await user.type(screen.getByPlaceholderText('profile (e.g. reviewer)'), 'reviewer');
    await user.click(screen.getByText('Create Template'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'A template named "review" already exists'
    );
    expect(name).toHaveValue('review');
  });

  it('are edited one at a time, each with its own values', async () => {
    server.routes['GET /agents/swarms/templates'] = {
      templates: [template('review'), template('deploy')],
      total: 2,
    };
    const user = show();
    await user.click((await screen.findAllByLabelText('Edit template'))[0]);
    expect(screen.getByPlaceholderText('e.g. review-and-deploy')).toHaveValue('review');
    await user.click(screen.getAllByLabelText('Edit template')[1]);
    expect(screen.getByPlaceholderText('e.g. review-and-deploy')).toHaveValue('deploy');
  });

  it('take their runs with them when they are deleted', async () => {
    server.routes['GET /agents/swarms'] = { runs: [run('completed')], total: 1 };
    server.routes['DELETE /agents/swarms/templates/t-review'] = () => {
      server.routes['GET /agents/swarms/templates'] = { templates: [], total: 0 };
      server.routes['GET /agents/swarms'] = { runs: [], total: 0 };
      return reply(204);
    };
    const user = show();
    await screen.findByText('Read the code');
    await user.click(await screen.findByLabelText('Delete template'));
    expect(await screen.findByText('No swarm runs yet')).toBeInTheDocument();
  });

  it('say why they were not deleted', async () => {
    server.routes['DELETE /agents/swarms/templates/t-review'] = reply(503, {
      error: 'Database not available',
    });
    const user = show();
    await user.click(await screen.findByLabelText('Delete template'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(screen.getByText('review')).toBeInTheDocument();
  });
});

describe('a run', () => {
  it('that the policy refuses keeps the task and says why', async () => {
    server.routes['POST /agents/swarms'] = reply(403, {
      error: 'Disabled by security policy (allowSwarms)',
    });
    const user = show();
    await user.click(await screen.findByRole('button', { name: 'Launch' }));
    const task = screen.getByPlaceholderText('Describe the task for the swarm...');
    await user.type(task, 'Read the code');
    await user.click(screen.getAllByRole('button', { name: 'Launch' }).at(-1)!);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Disabled by security policy (allowSwarms)'
    );
    expect(task).toHaveValue('Read the code');
  });

  it('shows its members, and why one failed', async () => {
    const failed = run('failed', { error: 'reviewer failed', completedAt: 2 });
    server.routes['GET /agents/swarms'] = { runs: [failed], total: 1 };
    server.routes['GET /agents/swarms/r1'] = {
      run: {
        ...failed,
        members: [
          {
            id: 'm1',
            swarmRunId: 'r1',
            role: 'reviewer',
            profileName: 'reviewer',
            delegationId: null,
            status: 'failed',
            result: 'Error: No provider is set',
            seqOrder: 0,
            createdAt: 1,
            startedAt: 1,
            completedAt: 2,
          },
        ],
      },
    };
    const user = show();
    await user.click(await screen.findByText('Read the code'));
    expect(await screen.findByText('Member Pipeline (1)')).toBeInTheDocument();
    expect(screen.getByText('Error: No provider is set')).toBeInTheDocument();
    expect(screen.getByText('reviewer failed')).toBeInTheDocument();
    expect(screen.queryByText('Cancel run')).not.toBeInTheDocument();
  });

  it('that cannot be cancelled any more says so and is loaded again', async () => {
    server.routes['GET /agents/swarms'] = { runs: [run('running')], total: 1 };
    server.routes['GET /agents/swarms/r1'] = { run: { ...run('running'), members: [] } };
    server.routes['POST /agents/swarms/r1/cancel'] = () => {
      server.routes['GET /agents/swarms'] = { runs: [run('completed')], total: 1 };
      server.routes['GET /agents/swarms/r1'] = { run: { ...run('completed'), members: [] } };
      return reply(404, { error: 'Active swarm run not found' });
    };
    const user = show();
    await user.click(await screen.findByText('Read the code'));
    await user.click(await screen.findByText('Cancel run'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Active swarm run not found');
    await waitFor(() => {
      expect(screen.queryByText('Cancel run')).not.toBeInTheDocument();
    });
    expect(screen.getByText('completed')).toBeInTheDocument();
  });

  it('does not stay "running" on screen after a request that failed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const members = [{ id: 'm1', role: 'reviewer', profileName: 'reviewer', status: 'running' }];
    server.routes['GET /agents/swarms'] = { runs: [run('running')], total: 1 };
    server.routes['GET /agents/swarms/r1'] = { run: { ...run('running'), members } };
    renderWithQuery(<SwarmsPage allowSubAgents />);
    await user.click(await screen.findByText('Read the code'));
    await screen.findByText('Member Pipeline (1)');
    server.routes['GET /agents/swarms/r1'] = reply(500, { error: 'Internal error' });
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(await screen.findByRole('alert')).toHaveTextContent('Internal error');
    const ended = run('completed', { result: 'All good' });
    server.routes['GET /agents/swarms'] = { runs: [ended], total: 1 };
    server.routes['GET /agents/swarms/r1'] = { run: { ...ended, members: [] } };
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(await screen.findByText('All good')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('Cancel run')).not.toBeInTheDocument();
    const asked = server.to('GET /agents/swarms/r1').length;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(server.to('GET /agents/swarms/r1')).toHaveLength(asked);
  });

  it('is asked for again only until it has ended', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.routes['GET /agents/swarms'] = { runs: [run('running')], total: 1 };
    show();
    await screen.findByText('running');
    server.routes['GET /agents/swarms'] = { runs: [run('completed')], total: 1 };
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(await screen.findByText('completed')).toBeInTheDocument();
    const asked = server.to('GET /agents/swarms').length;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(server.to('GET /agents/swarms')).toHaveLength(asked);
  });
});
