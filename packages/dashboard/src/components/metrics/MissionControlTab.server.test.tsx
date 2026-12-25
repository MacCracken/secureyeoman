// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import { mockServer, notImplemented, reply } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';
import type { MetricsSnapshot } from '../../types';
import { defaultLayout } from '../MissionControl/layout';
import { MissionControlTab } from './MissionControlTab';

vi.mock('../AgentWorldWidget', () => ({ AgentWorldWidget: () => null }));
vi.mock('../EntityWidget', () => ({ EntityWidget: () => null }));
vi.mock('../MetricsGraph', () => ({ MetricsGraph: () => null }));
vi.mock('./hooks', () => ({
  useCardLayout: () => ({
    cardLayouts: defaultLayout().cards.map((c) => ({ ...c, visible: true })),
    updateLayouts: () => {},
    sensors: [],
    handleDragEnd: () => {},
  }),
}));

let server: ReturnType<typeof mockServer>;

beforeEach(() => {
  server = mockServer({});
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const show = (metrics?: MetricsSnapshot) =>
  renderWithQuery(
    <MissionControlTab
      metrics={metrics}
      history={[]}
      heartbeatStatus={undefined}
      mcpServers={[]}
      enabledMcp={0}
      enabledHb={0}
      totalHbTasks={0}
      activeDelegations={undefined}
      personalities={[]}
      activePersonalities={[]}
      defaultPersonality={undefined}
      navigate={vi.fn()}
      onViewCosts={vi.fn()}
      editMode={false}
      setEditMode={vi.fn()}
      catalogueOpen={false}
      setCatalogueOpen={vi.fn()}
      bullshiftEnabled={false}
    />
  );

/** The card or tile with this label. */
const tile = (label: string) => screen.getByText(label).parentElement!;

it('does not show a figure the server cannot measure as zero', () => {
  // As GET /metrics answers when the tasks and the usage could not be read
  show({
    timestamp: 1,
    tasks: { inProgress: null, queueDepth: null, tasksToday: null, successRate: null },
    resources: { cpuPercent: null, memoryUsedMb: 512, costUsdToday: null, costUsdMonth: null },
    security: {},
  } as unknown as MetricsSnapshot);
  expect(tile('Tasks Today')).toHaveTextContent('Tasks Today-');
  expect(tile('Cost Today')).toHaveTextContent('Cost Today-- this month');
  expect(tile('CPU')).toHaveTextContent('CPU-');
  expect(tile('Memory')).toHaveTextContent('Memory512 MB');
  expect(tile('Tokens In')).toHaveTextContent('Tokens In-');
  // Nor a health that is not known as a failure
  expect(screen.queryByText('Down')).not.toBeInTheDocument();
  expect(screen.queryByText('Invalid')).not.toBeInTheDocument();
});

it('does not show a heartbeat that is not known as stopped', () => {
  show();
  expect(tile('Heartbeat')).toHaveTextContent('Heartbeat-- enabledUnknown');
  expect(screen.queryByText('Stopped')).not.toBeInTheDocument();
});

it('shows a success rate of zero, which is bad news', () => {
  show({ timestamp: 1, tasks: { tasksToday: 3, successRate: 0 } } as unknown as MetricsSnapshot);
  expect(tile('Tasks Today')).toHaveTextContent('0.0% success');
});

it('shows why a card has no data instead of "nothing there"', async () => {
  server.routes['GET /tasks'] = reply(503, { error: 'Tasks are out' });
  server.routes['GET /workflows'] = reply(503, { error: 'Workflows are out' });
  server.routes['GET /security/events'] = reply(503, { error: 'Events are out' });
  server.routes['GET /audit'] = reply(403, { error: 'You may not read the log' });
  server.routes['GET /costs/breakdown'] = notImplemented('Costs are not measured');
  show();
  for (const [title, message, empty] of [
    ['Active Tasks', 'Tasks are out', 'No active tasks'],
    ['Workflows', 'Workflows are out', 'No workflows'],
    ['Security Events', 'Events are out', 'No recent events'],
    ['Audit Stream', 'You may not read the log', 'No audit entries'],
    ['Cost Breakdown', 'Costs are not measured', 'No provider data yet'],
  ]) {
    const card = screen.getByRole('heading', { name: title }).closest<HTMLElement>('.card')!;
    expect(await within(card).findByRole('alert')).toHaveTextContent(message);
    expect(within(card).queryByText(empty)).not.toBeInTheDocument();
  }
});
