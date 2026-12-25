// @vitest-environment jsdom
/** The system details against the answers of sy-core, which leaves out what it does not measure. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NodeDetailsTab } from './SecurityNodesTab';
import { mockServer, reply } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';

const HOUR = 3_600_000;
const metrics = {
  timestamp: 1764590400000,
  tasks: {
    total: 0,
    tasksToday: 0,
    byStatus: {},
    byType: {},
    successRate: null,
    failureRate: null,
    avgDurationMs: null,
    minDurationMs: null,
    maxDurationMs: null,
    p50DurationMs: null,
    p95DurationMs: null,
    p99DurationMs: null,
    queueDepth: 0,
    inProgress: 0,
  },
  resources: {
    cpuPercent: 12,
    memoryUsedMb: 2048,
    memoryLimitMb: 8192,
    memoryPercent: 25,
    diskUsedMb: 1000,
    diskLimitMb: 4000,
    inputTokensToday: null,
    outputTokensToday: null,
    tokensUsedToday: null,
    tokensCachedToday: null,
    costUsdToday: null,
    costUsdMonth: null,
    apiCallsTotal: null,
    apiErrorsTotal: null,
    apiLatencyAvgMs: null,
  },
  security: {
    authAttemptsTotal: 3,
    authSuccessTotal: 2,
    authFailuresTotal: 1,
    activeSessions: null,
    permissionChecksTotal: null,
    permissionDenialsTotal: 0,
    blockedRequestsTotal: null,
    rateLimitHitsTotal: null,
    injectionAttemptsTotal: null,
    eventsBySeverity: { info: 3 },
    eventsByType: { auth_success: 2 },
    auditEntriesTotal: 3,
    auditChainValid: true,
    lastAuditVerification: 1764590400000,
  },
};
const routes = {
  // The fields of routes/health.rs: uptime is in milliseconds
  'GET /health': {
    status: 'ok',
    version: '0.5.5',
    uptime: 5 * HOUR + 60_000,
    uptimeSeconds: (5 * HOUR + 60_000) / 1000,
    environment: 'production',
    networkMode: 'local',
    checks: { database: true, auditChain: true },
  },
  'GET /metrics': metrics,
  'GET /mcp/servers': { servers: [], total: 0 },
};

async function open(name: string) {
  const header = (await screen.findByText(name)).closest('button')!;
  await userEvent.click(header);
  return header.parentElement!;
}

/** The value next to a label. */
const valueOf = (node: HTMLElement, label: string) =>
  within(node).getByText(label).nextElementSibling;

describe('System details', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows how long the server has been running', async () => {
    mockServer(routes);
    renderWithQuery(<NodeDetailsTab />);
    const node = await open('Agent Core');

    expect(await within(node).findByText('5h 1m')).toBeInTheDocument();
  });

  it('shows what is not measured as not available, and a measured 0 as 0', async () => {
    mockServer(routes);
    renderWithQuery(<NodeDetailsTab />);

    const security = await open('Security');
    expect(await within(security).findByText('3')).toBeInTheDocument();
    for (const label of [
      'Active Sessions',
      'Blocked Requests',
      'Injection Attempts',
      'Rate Limit Hits',
    ]) {
      expect(valueOf(security, label)).toHaveTextContent('not available');
    }
    // Nothing looks for injections, so there is nothing to call healthy
    expect(within(security).getByText('Unknown')).toBeInTheDocument();

    const memory = await open('Memory');
    expect(valueOf(memory, 'Cost Today')).toHaveTextContent('not available');
    expect(valueOf(memory, 'CPU %')).toHaveTextContent('12.0%');

    const tasks = await open('Task Queue');
    expect(valueOf(tasks, 'Success Rate')).toHaveTextContent('not available');
    expect(valueOf(tasks, 'Queue Depth')).toHaveTextContent('0');
  });

  it('calls nothing healthy when the metrics cannot be loaded', async () => {
    mockServer({ ...routes, 'GET /metrics': reply(503, { error: 'Database not available' }) });
    renderWithQuery(<NodeDetailsTab />);

    const memory = await open('Memory');
    expect(within(memory).getByText('Unknown')).toBeInTheDocument();
    expect(valueOf(memory, 'Memory Used')).toHaveTextContent('not available');
  });

  it('does not say that a chain was never verified when that could not be loaded', async () => {
    mockServer({ ...routes, 'GET /audit/stats': reply(503, { error: 'Database not available' }) });
    renderWithQuery(<NodeDetailsTab />);
    for (const name of ['Audit Chain', 'Postgres']) {
      expect(valueOf(await open(name), 'Last Verification')).toHaveTextContent(/^-$/);
    }
  });

  it('does not call the database down when the server does not answer', async () => {
    mockServer({ ...routes, 'GET /health': reply(502) });
    renderWithQuery(<NodeDetailsTab />);

    const core = await open('Agent Core');
    expect(await within(core).findByText('error')).toBeInTheDocument();
    const database = await open('Postgres');
    expect(valueOf(database, 'Connection')).toHaveTextContent('Unknown');
    expect(within(database).queryByText('Down')).not.toBeInTheDocument();
  });

  it('reports no database as down and no count of servers that it does not know', async () => {
    mockServer({
      ...routes,
      'GET /health': () => new Promise(() => {}),
      'GET /mcp/servers': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<NodeDetailsTab />);

    const database = await open('Postgres');
    expect(valueOf(database, 'Connection')).toHaveTextContent('Unknown');
    const mcp = await open('MCP Servers');
    expect(valueOf(mcp, 'Enabled / Total')).toHaveTextContent('not available');
  });
});
