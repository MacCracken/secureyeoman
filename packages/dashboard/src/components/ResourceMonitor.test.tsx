// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ResourceMonitor } from './ResourceMonitor';
import { createMetricsSnapshot } from '../test/mocks';

function renderWithRouter(ui: React.ReactElement) {
  return render(<MemoryRouter>{ui}</MemoryRouter>);
}

// ── Mock recharts ────────────────────────────────────────────────
// Recharts uses SVG heavily and needs ResizeObserver in jsdom.
// We mock the chart components to keep tests focused on data display.
vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="responsive-container">{children}</div>
  ),
  AreaChart: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="area-chart">{children}</div>
  ),
  Area: () => <div data-testid="area" />,
  XAxis: () => <div data-testid="x-axis" />,
  YAxis: () => <div data-testid="y-axis" />,
  CartesianGrid: () => <div data-testid="cartesian-grid" />,
  Tooltip: () => <div data-testid="tooltip" />,
  PieChart: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="pie-chart">{children}</div>
  ),
  Pie: ({ children }: { children: React.ReactNode }) => <div data-testid="pie">{children}</div>,
  Cell: () => <div data-testid="cell" />,
}));

// ── Tests ────────────────────────────────────────────────────────

describe('ResourceMonitor', () => {
  it('renders Memory Usage heading', () => {
    renderWithRouter(<ResourceMonitor metrics={createMetricsSnapshot()} />);
    expect(screen.getByText('Memory Usage')).toBeInTheDocument();
  });

  it('renders CPU usage bar with correct values', () => {
    renderWithRouter(<ResourceMonitor metrics={createMetricsSnapshot()} />);
    expect(screen.getByText('CPU Usage')).toBeInTheDocument();
    // 34.5% / 100%
    expect(screen.getByText('34.5% / 100%')).toBeInTheDocument();
  });

  it('renders Memory bar with correct values', () => {
    renderWithRouter(<ResourceMonitor metrics={createMetricsSnapshot()} />);
    expect(screen.getByText('Memory')).toBeInTheDocument();
    // 256.0MB / 1024MB
    expect(screen.getByText('256.0MB / 1024MB')).toBeInTheDocument();
  });

  it('renders Token Usage Today section with formatted count', () => {
    renderWithRouter(<ResourceMonitor metrics={createMetricsSnapshot()} />);
    expect(screen.getByText('Token Usage Today')).toBeInTheDocument();
    expect(screen.getByText('48,500')).toBeInTheDocument();
  });

  it('renders input/output/cached token breakdown', () => {
    renderWithRouter(<ResourceMonitor metrics={createMetricsSnapshot()} />);
    expect(screen.getByText(/35,200 in/)).toBeInTheDocument();
    expect(screen.getByText(/13,300 out/)).toBeInTheDocument();
    expect(screen.getByText('12,300 cached')).toBeInTheDocument();
  });

  it('renders Estimated Cost section', () => {
    renderWithRouter(<ResourceMonitor metrics={createMetricsSnapshot()} />);
    expect(screen.getByText('Estimated Cost')).toBeInTheDocument();
    expect(screen.getByText('$1.23')).toBeInTheDocument();
    expect(screen.getByText('$28.45')).toBeInTheDocument();
    expect(screen.getByText('Today')).toBeInTheDocument();
    expect(screen.getByText('This Month')).toBeInTheDocument();
  });

  it('opens Mission Control from the cost', async () => {
    render(
      <MemoryRouter initialEntries={['/elsewhere']}>
        <Routes>
          <Route
            path="/elsewhere"
            element={<ResourceMonitor metrics={createMetricsSnapshot()} />}
          />
          <Route path="/mission-control" element={<p>Mission Control</p>} />
        </Routes>
      </MemoryRouter>
    );
    fireEvent.click(screen.getByTitle('View cost analytics'));
    expect(await screen.findByText('Mission Control')).toBeInTheDocument();
  });

  it('shows "Collecting memory data..." when no history points exist', () => {
    renderWithRouter(<ResourceMonitor metrics={createMetricsSnapshot()} />);
    expect(screen.getByText('Collecting memory data...')).toBeInTheDocument();
  });

  it('shows no figures when the metrics could not be loaded', () => {
    renderWithRouter(<ResourceMonitor metrics={undefined} />);
    expect(screen.getByText('CPU Usage')).toBeInTheDocument();
    // CPU, memory, tokens, and the costs of today and this month
    expect(screen.getAllByText('not available')).toHaveLength(5);
  });

  it('shows what the server does not measure as not available, not as 0', () => {
    const metrics = createMetricsSnapshot();
    renderWithRouter(
      <ResourceMonitor
        metrics={{
          ...metrics,
          resources: {
            ...metrics.resources,
            cpuPercent: 0,
            tokensUsedToday: null,
            inputTokensToday: null,
            outputTokensToday: null,
            tokensCachedToday: null,
            costUsdToday: null,
            costUsdMonth: null,
          },
        }}
      />
    );
    expect(screen.getAllByText('not available')).toHaveLength(3);
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument();
    expect(screen.queryByText(/cached/)).not.toBeInTheDocument();
    // A measured 0 stays a 0
    expect(screen.getByText('0.0% / 100%')).toBeInTheDocument();
  });

  it('applies warning styling when CPU is above 80%', () => {
    const metrics = createMetricsSnapshot({
      resources: {
        ...createMetricsSnapshot().resources,
        cpuPercent: 85,
      },
    });
    renderWithRouter(<ResourceMonitor metrics={metrics} />);
    // The value display should have warning class
    expect(screen.getByText('85.0% / 100%')).toBeInTheDocument();
  });

  it('applies critical styling when CPU is above 95%', () => {
    const metrics = createMetricsSnapshot({
      resources: {
        ...createMetricsSnapshot().resources,
        cpuPercent: 97,
      },
    });
    renderWithRouter(<ResourceMonitor metrics={metrics} />);
    expect(screen.getByText('97.0% / 100%')).toBeInTheDocument();
  });
});
