// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { createMetricsSnapshot } from '../test/mocks';

// ── Mock lazy-loaded route components ────────────────────────────────

// Shows the path it was reached at
function Address({ page }: { page: string }) {
  const { pathname, search } = useLocation();
  return <div data-testid={page}>{pathname + search}</div>;
}

vi.mock('./MetricsPage', () => ({
  MetricsPage: () => <Address page="metrics-page" />,
}));

vi.mock('./SecurityPage', () => ({
  SecurityPage: () => <Address page="page" />,
}));

vi.mock('./TaskHistory', () => ({
  OpenTasks: () => <div data-testid="task-history-page">OpenTasks</div>,
}));

vi.mock('./PersonalitiesPage', () => ({
  PersonalityEditor: () => <div>PersonalityEditor</div>,
}));

vi.mock('./EditorPage', () => ({
  EditorPage: () => <div>EditorPage</div>,
}));

vi.mock('./ChatPage', () => ({
  ChatPage: () => <div>ChatPage</div>,
}));

vi.mock('./SettingsPage', () => ({
  SettingsPage: () => <Address page="page" />,
}));

vi.mock('./SkillsPage', () => ({
  SkillsPage: () => <Address page="page" />,
}));

vi.mock('./ConnectionsPage', () => ({
  ConnectionsPage: () => <Address page="page" />,
}));

vi.mock('./AgentsPage', () => ({
  AgentsPage: () => <Address page="page" />,
}));

vi.mock('./ExperimentsPage', () => ({
  ExperimentsPage: () => <div>ExperimentsPage</div>,
}));

vi.mock('../pages/WorkflowsPage', () => ({
  WorkflowsPage: () => <div>WorkflowsPage</div>,
}));

vi.mock('../pages/WorkflowBuilder', () => ({
  WorkflowBuilder: () => <div>WorkflowBuilder</div>,
}));

vi.mock('../pages/WorkflowRunDetail', () => ({
  WorkflowRunDetail: () => <div>WorkflowRunDetail</div>,
}));

// ── Mock hooks and layout components ─────────────────────────────────

vi.mock('../hooks/useAuth', () => ({
  useAuth: () => ({ logout: vi.fn() }),
}));

vi.mock('../hooks/useSidebar', () => ({
  useSidebar: () => ({ collapsed: false, setMobileOpen: vi.fn() }),
}));

vi.mock('../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ connected: true, reconnecting: false }),
}));

vi.mock('./Sidebar', () => ({
  Sidebar: () => <div data-testid="sidebar">Sidebar</div>,
}));

vi.mock('./SearchBar', () => ({
  SearchBar: () => <div>SearchBar</div>,
}));

vi.mock('./NotificationBell', () => ({
  NotificationBell: () => <div>NotificationBell</div>,
}));

vi.mock('./OnboardingWizard', () => ({
  OnboardingWizard: () => <div>OnboardingWizard</div>,
}));

vi.mock('./common/ErrorBoundary', () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

// ── Mock API client ──────────────────────────────────────────────────

vi.mock('../api/client', () => ({
  fetchHealth: vi.fn(),
  fetchMetrics: vi.fn(),
  fetchOnboardingStatus: vi.fn(),
  fetchAiHealth: vi.fn(),
}));

import * as api from '../api/client';

const mockFetchHealth = vi.mocked(api.fetchHealth);
const mockFetchMetrics = vi.mocked(api.fetchMetrics);
const mockFetchOnboardingStatus = vi.mocked(api.fetchOnboardingStatus);
const mockFetchAiHealth = vi.mocked(api.fetchAiHealth);

// ── Import after mocks ───────────────────────────────────────────────
import { DashboardLayout } from './DashboardLayout';

// ── Helpers ──────────────────────────────────────────────────────────

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
    },
  });
}

function renderAt(path: string) {
  const qc = createQueryClient();
  return render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={qc}>
        <DashboardLayout />
      </QueryClientProvider>
    </MemoryRouter>
  );
}

// ── Tests ─────────────────────────────────────────────────────────────

describe('DashboardLayout routing', () => {
  beforeEach(() => {
    vi.resetAllMocks();

    mockFetchHealth.mockResolvedValue({
      status: 'ok',
      version: '1.0.0',
      uptime: 3_600_000,
      checks: { database: true, auditChain: true },
    });
    mockFetchMetrics.mockResolvedValue(createMetricsSnapshot());
    mockFetchOnboardingStatus.mockResolvedValue({
      needed: false,
      agentName: 'Friday',
      personality: null,
    });
    mockFetchAiHealth.mockResolvedValue({
      status: 'configured',
      provider: 'openai',
      model: 'gpt-4',
      local: false,
    });
  });

  it('renders MetricsPage at /mission-control', async () => {
    renderAt('/mission-control');
    expect(await screen.findByTestId('metrics-page')).toHaveTextContent('/mission-control');
  });

  it('redirects / to /mission-control', async () => {
    renderAt('/');
    expect(await screen.findByTestId('metrics-page')).toHaveTextContent('/mission-control');
  });

  it('redirects unknown paths to /mission-control', async () => {
    renderAt('/nonexistent-route');
    expect(await screen.findByTestId('metrics-page')).toHaveTextContent('/mission-control');
  });

  it('redirects the former path /metrics and keeps the tab', async () => {
    renderAt('/metrics?tab=costs');
    expect(await screen.findByTestId('metrics-page')).toHaveTextContent(
      '/mission-control?tab=costs'
    );
  });

  it('opens the cost tab at /costs', async () => {
    renderAt('/costs');
    expect(await screen.findByTestId('metrics-page')).toHaveTextContent(
      '/mission-control?tab=costs'
    );
  });

  // At the page's own address its entry in the sidebar is marked, and a reload finds the tab again.
  it.each([
    ['/reports', '/security?tab=reports-logs'],
    ['/marketplace', '/skills?tab=marketplace'],
    ['/mcp', '/connections?tab=mcp'],
    ['/routing-rules', '/connections?tab=routing'],
    ['/security-settings', '/settings?tab=security'],
    ['/api-keys', '/settings?tab=keys'],
    ['/roles', '/settings?tab=roles'],
    ['/souls', '/settings?tab=souls'],
    ['/a2a', '/agents?tab=a2a'],
    ['/multimodal', '/agents?tab=multimodal'],
  ])('leads from %s to %s', async (path, address) => {
    renderAt(path);
    expect(await screen.findByTestId('page')).toHaveTextContent(address);
  });

  it('renders the sidebar', async () => {
    renderAt('/mission-control');
    expect(await screen.findByTestId('sidebar')).toBeInTheDocument();
  });

  it('renders OpenTasks (via /automation redirect) at /tasks', async () => {
    renderAt('/tasks');
    expect(await screen.findByTestId('task-history-page')).toBeInTheDocument();
  });
});
