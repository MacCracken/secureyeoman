// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { clearAuthTokens, setAuthTokens } from '../../../api/client';
import { createMetricsSnapshot } from '../../../test/mocks';
import type { MissionCardId } from '../../MissionControl/registry';
import { CicdMonitorWidget } from './CicdMonitorWidget';
import { GitPanelWidget } from './GitPanelWidget';
import { MissionCardEmbed } from './MissionCardEmbed';
import { PipelineWidget } from './PipelineWidget';
import { TerminalWidget } from './TerminalWidget';
import { TrainingLiveNode } from './TrainingLiveNode';

const notImplemented = (what: string) =>
  Response.json(
    {
      error: 'Not Implemented',
      message: `${what} is not implemented on this server yet`,
      statusCode: 501,
    },
    { status: 501 }
  );

/** Answers by method and path; anything else is a 404. */
let answers: Record<string, (init: RequestInit) => Response>;
const fetchMock = vi.fn((url: string, init: RequestInit = {}) =>
  Promise.resolve(
    answers[`${init.method ?? 'GET'} ${url.split('?')[0]}`]?.(init) ??
      Response.json({ error: 'Not found' }, { status: 404 })
  )
);

function show(widget: ReactElement) {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>{widget}</MemoryRouter>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  setAuthTokens('old', 'refresh');
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  answers = {
    'POST /api/v1/auth/refresh': () => Response.json({ accessToken: 'new' }),
  };
});

afterEach(() => {
  clearAuthTokens();
  vi.unstubAllGlobals();
});

/** The answer for a renewed token; the one that has expired is refused. */
const withNewToken = (answer: () => Response) => (init: RequestInit) =>
  (init.headers as Record<string, string>).Authorization === 'Bearer new'
    ? answer()
    : Response.json({ error: 'Invalid or expired token' }, { status: 401 });

const RUN_ID = '01942f6e-0000-7000-8000-000000000001';
const run = (status: string) => ({
  id: RUN_ID,
  workflowId: 'w1',
  workflowName: 'Nightly report',
  status,
  input: null,
  output: null,
  error: null,
  triggeredBy: 'manual',
  createdAt: Date.now(),
  startedAt: Date.now(),
  completedAt: null,
});

describe('PipelineWidget', () => {
  it('lists the runs, with an expired token renewed, and shows the steps of one', async () => {
    let status = 'running';
    answers['GET /api/v1/workflows/runs'] = withNewToken(() =>
      Response.json({ runs: [run('running')], total: 1 })
    );
    answers[`GET /api/v1/workflows/runs/${RUN_ID}`] = () =>
      Response.json({
        run: {
          ...run(status),
          stepRuns: [
            {
              id: 'sr1',
              runId: RUN_ID,
              stepId: 'step-1',
              stepName: 'Collect',
              stepType: 'agent',
              status,
              input: null,
              output: null,
              error: null,
              startedAt: null,
              completedAt: null,
              durationMs: null,
            },
          ],
        },
      });
    show(<PipelineWidget />);
    await userEvent.click(await screen.findByRole('button', { name: /Nightly report/ }));
    expect(await screen.findByText('Collect')).toBeInTheDocument();
    expect(screen.getByText('agent')).toBeInTheDocument();
    expect(screen.getByText('running')).toBeInTheDocument();

    status = 'completed';
    // A running workflow is asked for again every two seconds
    expect(await screen.findByText('completed', {}, { timeout: 4000 })).toBeInTheDocument();
  });

  it('says why the runs could not be loaded', async () => {
    answers['GET /api/v1/workflows/runs'] = () =>
      Response.json({ error: 'Database not available' }, { status: 503 });
    show(<PipelineWidget />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
  });
});

describe('CicdMonitorWidget', () => {
  it('says that the server cannot ask the CI system, instead of showing no events', async () => {
    answers['POST /api/v1/mcp/tools/call'] = () => notImplemented('Calling MCP tools');
    show(<CicdMonitorWidget />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Calling MCP tools is not implemented on this server yet'
    );
    expect(screen.queryByText('No recent CI events')).not.toBeInTheDocument();
  });

  it('renews an expired token', async () => {
    answers['POST /api/v1/mcp/tools/call'] = withNewToken(() =>
      Response.json({ result: [{ id: 1, name: 'build', status: 'success', head_branch: 'main' }] })
    );
    show(<CicdMonitorWidget provider="github" />);
    expect(await screen.findByText('build')).toBeInTheDocument();
  });
});

describe('TerminalWidget', () => {
  it('shows the reason a command failed', async () => {
    answers['POST /api/v1/terminal/execute'] = () => notImplemented('Running terminal commands');
    show(<TerminalWidget />);
    await userEvent.type(screen.getByPlaceholderText('Enter command...'), 'ls{Enter}');
    expect(
      await screen.findByText('Running terminal commands is not implemented on this server yet')
    ).toBeInTheDocument();
  });

  it('renews an expired token for the worktrees', async () => {
    answers['GET /api/v1/terminal/worktrees'] = withNewToken(() =>
      Response.json({ worktrees: [{ id: 'wt1', path: '/wt1', branch: 'feature', createdAt: '' }] })
    );
    show(<TerminalWidget />);
    expect(await screen.findByText('wt1 (feature)')).toBeInTheDocument();
  });
});

describe('GitPanelWidget', () => {
  it('does not call a tree clean that it could not read', async () => {
    answers['POST /api/v1/terminal/execute'] = () => notImplemented('Running terminal commands');
    show(<GitPanelWidget />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Running terminal commands is not implemented on this server yet'
    );
    expect(screen.queryByText('Clean working tree')).not.toBeInTheDocument();
  });

  it('keeps the message of a commit that failed', async () => {
    answers['POST /api/v1/terminal/execute'] = (init) => {
      const { command } = JSON.parse(init.body as string) as { command: string };
      return Response.json(
        command.startsWith('git commit')
          ? { output: '', error: 'nothing to commit', exitCode: 1, cwd: '.' }
          : { output: '', error: '', exitCode: 0, cwd: '.' }
      );
    };
    show(<GitPanelWidget />);
    expect(await screen.findByText('Clean working tree')).toBeInTheDocument();
    await userEvent.type(screen.getByPlaceholderText('Commit message...'), 'fix: x');
    await userEvent.click(screen.getByText('Commit'));
    expect(await screen.findByRole('alert')).toHaveTextContent('nothing to commit');
    expect(screen.getByPlaceholderText('Commit message...')).toHaveValue('fix: x');
  });
});

describe('TrainingLiveNode', () => {
  it('says that there is no stream instead of showing zeros', async () => {
    answers['GET /api/v1/training/stream'] = () => notImplemented('The training event stream');
    show(<TrainingLiveNode />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The training event stream is not implemented on this server yet'
    );
    expect(screen.queryByText('samples/min')).not.toBeInTheDocument();
  });

  it('tells how many conversations it scored', async () => {
    answers['POST /api/v1/training/quality/score'] = () => Response.json({ scored: 3 });
    show(<TrainingLiveNode />);
    await userEvent.click(screen.getByRole('button', { name: 'Score Now' }));
    expect(await screen.findByText('Scored 3 conversation(s)')).toBeInTheDocument();
  });
});

describe('MissionCardEmbed', () => {
  const card = (cardId: MissionCardId) => {
    show(<MissionCardEmbed cardId={cardId} />);
  };
  const value = (label: string) => screen.getByText(label).nextElementSibling;

  it('reads the health and the MCP servers from where they are', async () => {
    answers['GET /health'] = () =>
      Response.json({
        status: 'ok',
        version: '0.5.5',
        uptime: 1,
        checks: { database: true, auditChain: true },
      });
    answers['GET /api/v1/mcp/servers'] = () =>
      Response.json({
        servers: [
          { id: 'a', enabled: true },
          { id: 'b', enabled: false },
        ],
        total: 2,
      });
    card('system-health');
    expect(value('Status')).toHaveTextContent('-');
    await waitFor(() => {
      expect(value('Status')).toHaveTextContent('Healthy');
    });
    await waitFor(() => {
      expect(value('MCP Servers')).toHaveTextContent('1 of 2 enabled');
    });
  });

  it('shows the figures of the metrics', async () => {
    answers['GET /api/v1/metrics'] = () => Response.json(createMetricsSnapshot());
    card('cost-breakdown');
    expect(await screen.findByText('$1.23')).toBeInTheDocument();
    expect(value('Spend This Month')).toHaveTextContent('$28.45');
    expect(value('Tokens Today')).toHaveTextContent('48500');
  });

  it('shows no figure for what the server has not measured', async () => {
    const metrics = createMetricsSnapshot();
    answers['GET /api/v1/metrics'] = () =>
      Response.json({
        ...metrics,
        resources: { ...metrics.resources, cpuPercent: 12.34, memoryPercent: null },
      });
    card('resource-monitoring');
    expect(await screen.findByText('12.3%')).toBeInTheDocument();
    expect(value('Memory')).toHaveTextContent('-');
  });

  it('counts the runs of the workflows', async () => {
    answers['GET /api/v1/workflows/runs'] = () =>
      Response.json({
        runs: [run('running'), run('completed'), { ...run('completed'), createdAt: 1 }],
        total: 3,
      });
    card('workflow-runs');
    await waitFor(() => {
      expect(value('Completed Today')).toHaveTextContent('1');
    });
    expect(value('Running')).toHaveTextContent('1');
    expect(value('Failed Today')).toHaveTextContent('0');
  });

  it('says why there are no figures', async () => {
    answers['GET /api/v1/metrics'] = () => Response.json({ error: 'overloaded' }, { status: 500 });
    card('active-tasks');
    expect(await screen.findByRole('alert')).toHaveTextContent('overloaded');
  });
});
