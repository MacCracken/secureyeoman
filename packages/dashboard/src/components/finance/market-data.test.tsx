import { cloneElement, type ReactElement } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TradingDashboardWidget } from './TradingDashboardWidget';
import { FinancialChartsCard } from './FinancialChartsCard';
import { CandlestickChart } from './CandlestickChart';

// jsdom has no layout, so give the charts the size their container would.
vi.mock('recharts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('recharts')>()),
  ResponsiveContainer: ({ children }: { children: ReactElement<Record<string, unknown>> }) =>
    cloneElement(children, { width: 600, height: 300 }),
}));

const day = (open: string, high: string, low: string, close: string) => ({
  '1. open': open,
  '2. high': high,
  '3. low': low,
  '4. close': close,
  '5. volume': '1000',
});

const ALPHA_VANTAGE = {
  'Meta Data': { '2. Symbol': 'AAPL' },
  'Time Series (Daily)': {
    '2026-03-02': day('201.10', '209.20', '199.30', '207.40'),
    '2026-03-01': day('200', '205', '195', '201'),
  },
};
const FINNHUB = {
  s: 'ok',
  t: [1772409600, 1772496000],
  o: [200, 201.1],
  h: [205, 209.2],
  l: [195, 199.3],
  c: [201, 207.4],
  v: [1000, 1000],
};
const FINNHUB_QUOTE = { c: 207.4, d: 1, dp: 0.5, h: 209, l: 199, o: 201, pc: 206, t: 1790000000 };

function renderWithAnswer(historical: unknown, ui: ReactElement) {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve(
        url.includes('/trading/historical')
          ? Response.json(historical)
          : Response.json({ error: 'unreachable' }, { status: 502 })
      )
    )
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

// The first chart that is drawn takes seconds on a busy machine.
describe('charts with a market data key configured', { timeout: 20_000 }, () => {
  it.each([
    ['Alpha Vantage', { provider: 'alphavantage', symbol: 'AAPL', data: ALPHA_VANTAGE }],
    ['Finnhub', { provider: 'finnhub', symbol: 'AAPL', data: FINNHUB }],
    ['a core that passes the answer through', ALPHA_VANTAGE],
  ])('shows the prices of %s in the trading widget', async (_provider, answer) => {
    renderWithAnswer(answer, <TradingDashboardWidget />);
    expect(await screen.findByText('207.40')).toBeInTheDocument();
    expect(screen.queryByText('DEMO')).not.toBeInTheDocument();
  });

  it('draws the prices of the provider on the financial charts card', async () => {
    const { container } = renderWithAnswer(ALPHA_VANTAGE, <FinancialChartsCard />);
    await vi.waitFor(() => {
      expect(container.querySelectorAll('.candle')).toHaveLength(2);
    });
  });

  it('falls back to labelled demo data when the answer holds no history', async () => {
    renderWithAnswer(FINNHUB_QUOTE, <TradingDashboardWidget />);
    expect(await screen.findByText('DEMO')).toBeInTheDocument();
  });
});

describe('CandlestickChart', () => {
  it('draws each candle at its prices', () => {
    const { container } = render(
      <CandlestickChart
        data={[
          { date: 'a', open: 100, high: 120, low: 80, close: 110 },
          { date: 'b', open: 110, high: 110, low: 100, close: 100 },
        ]}
      />
    );
    const [first, second] = [...container.querySelectorAll('.candle')].map((candle) => {
      const wick = candle.querySelector('line')!;
      const body = candle.querySelector('rect')!;
      const top = Number(body.getAttribute('y'));
      return {
        high: Number(wick.getAttribute('y1')),
        low: Number(wick.getAttribute('y2')),
        bodyTop: top,
        bodyBottom: top + Number(body.getAttribute('height')),
      };
    });

    // The first candle gives the scale: 80 to 120.
    const yOf = (price: number) => first.low - ((price - 80) / 40) * (first.low - first.high);
    expect(first.low - first.high).toBeGreaterThan(100);
    expect(first.bodyTop).toBeCloseTo(yOf(110));
    expect(first.bodyBottom).toBeCloseTo(yOf(100));
    expect(second.high).toBeCloseTo(yOf(110));
    expect(second.low).toBeCloseTo(yOf(100));
    expect(second.bodyTop).toBeCloseTo(yOf(110));
    expect(second.bodyBottom).toBeCloseTo(yOf(100));
  });
});
