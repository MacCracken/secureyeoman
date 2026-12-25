// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CostsTab } from './CostsDashboard';

const usage = {
  inputTokensUsed: 1200,
  outputTokensUsed: 300,
  tokensUsed: 1500,
  costUsd: 0.25,
  calls: 3,
  errors: 1,
};
const resources = {
  inputTokensToday: 1200,
  outputTokensToday: 300,
  tokensUsedToday: 1500,
  tokensCachedToday: 0,
  costUsdToday: 0.25,
  costUsdMonth: 1.5,
  apiCallsTotal: 3,
  apiErrorsTotal: 1,
  apiLatencyAvgMs: 850,
};

/** The routes in crates/sy-core/src/routes/analytics.rs */
describe('CostsTab', () => {
  let answers: Record<string, () => Response>;
  const sent: [string, string | undefined][] = [];

  beforeEach(() => {
    sent.length = 0;
    answers = {
      '/api/v1/metrics': () => Response.json({ resources }),
      '/api/v1/costs/breakdown': () =>
        Response.json({ byProvider: { anthropic: usage }, recommendations: [] }),
      '/api/v1/costs/history': () =>
        Response.json({
          records: [],
          totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, calls: 0 },
        }),
      '/api/v1/costs/reset': () => Response.json({ success: true, stat: 'errors' }),
      '/api/v1/soul/personalities': () => Response.json({ personalities: [] }),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        sent.push([url, init?.body as string | undefined]);
        return Promise.resolve(answers[url.split('?')[0]]());
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const renderTab = () =>
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <CostsTab />
      </QueryClientProvider>
    );
  const refused =
    (error: string, status = 503) =>
    () =>
      Response.json({ error }, { status });

  it('shows what each provider was paid', async () => {
    renderTab();
    const row = (await screen.findByText('anthropic')).closest('tr')!;
    expect(within(row).getByText('$0.2500')).toBeInTheDocument();
    expect(await screen.findByText('$1.5000')).toBeInTheDocument();
    expect(screen.getByText('850 ms')).toBeInTheDocument();
  });

  it('does not show a failed request as no costs', async () => {
    answers['/api/v1/costs/breakdown'] = refused('Database not available');
    answers['/api/v1/costs/history'] = refused('Database not available');
    renderTab();
    expect(await screen.findByText(/costs could not be loaded: Database/)).toBeInTheDocument();
    expect(screen.queryByText('No provider data available yet.')).not.toBeInTheDocument();
    expect(screen.queryByText(/No recommendations/)).not.toBeInTheDocument();

    await userEvent.click(screen.getByText('history'));
    expect(await screen.findByText(/usage could not be loaded: Database/)).toBeInTheDocument();
    expect(screen.queryByText(/No usage records found/)).not.toBeInTheDocument();
  });

  it('shows figures the server could not measure as not available, not as 0', async () => {
    answers['/api/v1/metrics'] = () =>
      Response.json({
        resources: Object.fromEntries(Object.keys(resources).map((name) => [name, null])),
      });
    renderTab();
    expect(await screen.findAllByText('not available')).toHaveLength(7);
    expect(screen.getByText('not available in / not available out')).toBeInTheDocument();
    expect(screen.queryByText('$0.0000')).not.toBeInTheDocument();
  });

  it('asks for whole UTC days, wherever the reader is', async () => {
    vi.stubEnv('TZ', 'America/New_York');
    expect(new Date(0).getTimezoneOffset()).toBe(300);
    renderTab();
    await userEvent.click(screen.getByText('history'));
    await screen.findByText(/No usage records found/);
    const [from, to] = document.querySelectorAll('input[type="date"]');
    fireEvent.change(from, { target: { value: '2026-08-01' } });
    fireEvent.change(to, { target: { value: '2026-08-31' } });
    await userEvent.click(screen.getByText('Apply'));
    await vi.waitFor(() => {
      const query = new URL(sent.at(-1)![0], 'http://x').searchParams;
      expect(query.get('from')).toBe(String(Date.UTC(2026, 7, 1)));
      expect(query.get('to')).toBe(String(Date.UTC(2026, 8, 1) - 1));
    });
  });

  it('resets a counter, and shows why when it could not', async () => {
    renderTab();
    await screen.findByText('anthropic');
    await userEvent.click(screen.getByTitle('Reset error counter'));
    expect(sent).toContainEqual(['/api/v1/costs/reset', '{"stat":"errors"}']);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    answers['/api/v1/costs/reset'] = refused('Insufficient permissions', 403);
    await userEvent.click(screen.getByTitle('Reset Avg Latency'));
    expect(sent.at(-1)).toEqual(['/api/v1/costs/reset', '{"stat":"latency"}']);
    expect(await screen.findByRole('alert')).toHaveTextContent('Insufficient permissions');
  });
});
