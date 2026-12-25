// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { FullMetricsTab } from './FullMetrics';
import { createMetricsSnapshot } from '../../test/mocks';
import type { MetricsSnapshot } from '../../types';

vi.mock('recharts', async (importOriginal) => {
  const { ResponsiveContainer: _, ...actual } = await importOriginal<typeof import('recharts')>();
  return { ...actual, ResponsiveContainer: () => <div data-testid="chart" /> };
});

function show(metrics?: MetricsSnapshot) {
  render(
    <FullMetricsTab metrics={metrics} history={[]} navigate={vi.fn()} onViewCosts={vi.fn()} />
  );
}

const valueOf = (label: string) => screen.getAllByText(label)[0].nextElementSibling;

describe('Full metrics', () => {
  it('shows what the server does not measure as not available, not as 0', () => {
    const measured = createMetricsSnapshot();
    show({
      ...measured,
      tasks: { ...measured.tasks, successRate: null, avgDurationMs: null },
      resources: { ...measured.resources, apiCallsTotal: null, apiErrorsTotal: null },
      security: {
        ...measured.security,
        activeSessions: null,
        blockedRequestsTotal: null,
        rateLimitHitsTotal: null,
        permissionChecksTotal: null,
        permissionDenialsTotal: 0,
        injectionAttemptsTotal: null,
      },
    });

    for (const label of [
      'Success Rate',
      'Avg Duration',
      'Total Calls',
      'Active Sessions',
      'Blocked Requests',
      'Rate Limit Hits',
      'Injection Attempts',
      'Total Checks',
      'Denial rate',
      'Error rate',
    ]) {
      expect(valueOf(label), label).toHaveTextContent('not available');
    }
    expect(valueOf('Denials')).toHaveTextContent('0');
    expect(screen.queryByText('No Active Threats')).not.toBeInTheDocument();
    expect(screen.getByText('Threats not measured')).toBeInTheDocument();
    // No finished task is not a missed target
    expect(screen.queryByText('Below Target')).not.toBeInTheDocument();
  });

  it('claims nothing when the metrics could not be loaded', () => {
    show(undefined);
    expect(valueOf('Total Tasks')).toHaveTextContent('not available');
    expect(valueOf('CPU')).toHaveTextContent('not available');
    expect(screen.queryByText('No Active Threats')).not.toBeInTheDocument();
    expect(screen.queryByText('0')).not.toBeInTheDocument();
  });
});
