/**
 * CandlestickChart — OHLCV candlestick chart using Recharts ComposedChart (Phase 125)
 */

import { useMemo } from 'react';
import {
  ComposedChart,
  Bar,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Cell,
} from 'recharts';
import { seriesOrder } from '../../utils/chart-order';

export interface OhlcvPoint {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

interface CandlestickChartProps {
  data: OhlcvPoint[];
  movingAverages?: number[];
  showVolume?: boolean;
  height?: number;
}

interface ChartRow {
  date: string;
  open: number;
  close: number;
  /** Lowest and highest price: what the bar of this row spans on the price axis. */
  range: [number, number];
  isUp: boolean;
  volume?: number;
  [key: string]: unknown;
}

function computeSMA(data: OhlcvPoint[], period: number): (number | null)[] {
  const result: (number | null)[] = [];
  for (let i = 0; i < data.length; i++) {
    if (i < period - 1) {
      result.push(null);
      continue;
    }
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += data[j].close;
    result.push(sum / period);
  }
  return result;
}

const MA_COLORS = ['#f59e0b', '#8b5cf6', '#06b6d4', '#ec4899'];

// Custom bar shape rendering a candle body + wicks. The bar spans low to high, which gives the
// scale to place open and close on.
function CandleShape(props: Record<string, unknown>) {
  const { x, y, width, height, payload } = props as {
    x: number;
    y: number;
    width: number;
    height: number;
    payload: ChartRow;
  };
  if (!payload) return null;
  const color = payload.isUp ? '#22c55e' : '#ef4444';
  const cx = x + width / 2;
  const [low, high] = payload.range;
  const yOf = (price: number) => (high > low ? y + ((high - price) / (high - low)) * height : y);
  const bodyTop = yOf(Math.max(payload.open, payload.close));
  const bodyBottom = yOf(Math.min(payload.open, payload.close));
  return (
    <g className="candle">
      <line x1={cx} y1={y} x2={cx} y2={y + height} stroke={color} strokeWidth={1} />
      <rect
        x={x + 1}
        y={bodyTop}
        width={Math.max(1, width - 2)}
        height={Math.max(1, bodyBottom - bodyTop)}
        fill={color}
        rx={1}
      />
    </g>
  );
}

export function CandlestickChart({
  data,
  movingAverages = [],
  showVolume = false,
  height = 400,
}: CandlestickChartProps) {
  const chartData = useMemo(() => {
    const mas = movingAverages.map((p) => ({ period: p, values: computeSMA(data, p) }));

    return data.map((d, i) => {
      const isUp = d.close >= d.open;
      const row: ChartRow = {
        date: d.date,
        open: d.open,
        close: d.close,
        range: [d.low, d.high],
        isUp,
        volume: d.volume,
      };
      for (const ma of mas) {
        row[`sma${ma.period}`] = ma.values[i];
      }
      return row;
    });
  }, [data, movingAverages]);

  if (!data.length) return <p className="text-muted-foreground text-sm">No data</p>;

  const allLow = Math.min(...data.map((d) => d.low));
  const allHigh = Math.max(...data.map((d) => d.high));
  const pad = (allHigh - allLow) * 0.05 || 1;

  return (
    <ResponsiveContainer width="100%" height={height}>
      <ComposedChart data={chartData} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
        <CartesianGrid strokeDasharray="3 3" className="stroke-muted" yAxisId="price" />
        <XAxis
          dataKey="date"
          tick={{ fontSize: 10 }}
          interval={Math.max(0, Math.floor(data.length / 8))}
        />
        <YAxis domain={[allLow - pad, allHigh + pad]} tick={{ fontSize: 10 }} yAxisId="price" />
        {showVolume && <YAxis yAxisId="volume" orientation="right" tick={{ fontSize: 9 }} hide />}
        <Tooltip
          contentStyle={{
            backgroundColor: 'hsl(var(--card))',
            border: '1px solid hsl(var(--border))',
            borderRadius: '6px',
            fontSize: '12px',
          }}
          itemSorter={seriesOrder([
            'range',
            'volume',
            ...movingAverages.map((period) => `sma${period}`),
          ])}
          formatter={(value, name) => {
            if (Array.isArray(value)) {
              return [value.map((v) => Number(v).toFixed(2)).join(' – '), 'Range'];
            }
            return [Number(value).toFixed(2), name];
          }}
        />

        {/* Candles */}
        <Bar dataKey="range" yAxisId="price" shape={<CandleShape />} isAnimationActive={false}>
          {chartData.map((row, i) => (
            <Cell key={i} fill={row.isUp ? '#22c55e' : '#ef4444'} />
          ))}
        </Bar>

        {/* Volume bars */}
        {showVolume && (
          <Bar dataKey="volume" yAxisId="volume" opacity={0.3} isAnimationActive={false}>
            {chartData.map((row, i) => (
              <Cell key={i} fill={row.isUp ? '#22c55e' : '#ef4444'} />
            ))}
          </Bar>
        )}

        {/* Moving averages */}
        {movingAverages.map((period, i) => (
          <Line
            key={period}
            type="monotone"
            dataKey={`sma${period}`}
            stroke={MA_COLORS[i % MA_COLORS.length]}
            strokeWidth={1.5}
            dot={false}
            yAxisId="price"
            connectNulls={false}
            isAnimationActive={false}
            name={`SMA ${period}`}
          />
        ))}
      </ComposedChart>
    </ResponsiveContainer>
  );
}
