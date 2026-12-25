// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AlertRulesTab } from './AlertRulesTab';
import type { AlertRule } from '../../types';

vi.mock('../../api/client', () => ({
  listAlertRules: vi.fn(),
  patchAlertRule: vi.fn(),
  deleteAlertRule: vi.fn(),
}));

import * as api from '../../api/client';

const mockList = vi.mocked(api.listAlertRules);
const mockPatch = vi.mocked(api.patchAlertRule);
const mockDelete = vi.mocked(api.deleteAlertRule);

const NOW = 1_700_000_000_000;

function makeRule(overrides: Partial<AlertRule> = {}): AlertRule {
  return {
    id: 'rule-1',
    name: 'High rate limit',
    metricPath: 'security.rateLimitHitsTotal',
    operator: 'gt',
    threshold: 100,
    channels: [{ type: 'slack', url: 'https://hooks.slack.com/x' }],
    enabled: true,
    cooldownSeconds: 300,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

async function openEditForm() {
  mockList.mockResolvedValue({ rules: [makeRule()] });
  wrap(<AlertRulesTab />);
  await screen.findByText('High rate limit');
  await userEvent.click(screen.getAllByRole('button')[0]);
  await userEvent.click(screen.getByText('Edit'));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockList.mockResolvedValue({ rules: [] });
  mockPatch.mockResolvedValue({ rule: makeRule() });
  mockDelete.mockResolvedValue(undefined);
});

describe('AlertRulesTab', () => {
  it('renders empty state when no rules', async () => {
    mockList.mockResolvedValue({ rules: [] });
    wrap(<AlertRulesTab />);
    await waitFor(() => {
      expect(screen.getByText(/No alert rules yet/i)).toBeInTheDocument();
    });
  });

  it('renders a list of rules', async () => {
    mockList.mockResolvedValue({ rules: [makeRule()] });
    wrap(<AlertRulesTab />);
    await waitFor(() => {
      expect(screen.getByText('High rate limit')).toBeInTheDocument();
    });
    expect(screen.getByText('security.rateLimitHitsTotal')).toBeInTheDocument();
    expect(screen.getByText('slack')).toBeInTheDocument();
  });

  it('toggles enabled/disabled via toggle button', async () => {
    mockList.mockResolvedValue({ rules: [makeRule({ enabled: true })] });
    wrap(<AlertRulesTab />);
    await waitFor(() => screen.getByTitle(/Disable/i));
    await userEvent.click(screen.getByTitle(/Disable/i));
    expect(mockPatch).toHaveBeenCalledWith('rule-1', { enabled: false });
  });

  it('shows loading state while fetching', async () => {
    let resolve: (v: { rules: AlertRule[] }) => void;
    mockList.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      })
    );
    wrap(<AlertRulesTab />);
    expect(screen.getByText(/Loading rules/i)).toBeInTheDocument();
    resolve!({ rules: [] });
  });

  it('shows error state on fetch failure', async () => {
    mockList.mockRejectedValue(new Error('Network error'));
    wrap(<AlertRulesTab />);
    await waitFor(() => {
      expect(screen.getByText(/Failed to load alert rules/i)).toBeInTheDocument();
    });
  });

  it('shows channel type badges', async () => {
    mockList.mockResolvedValue({
      rules: [makeRule({ channels: [{ type: 'pagerduty', routingKey: 'key' }] })],
    });
    wrap(<AlertRulesTab />);
    await waitFor(() => {
      expect(screen.getByText('pagerduty')).toBeInTheDocument();
    });
  });

  it('expand row shows rule details', async () => {
    mockList.mockResolvedValue({ rules: [makeRule({ description: 'My description' })] });
    wrap(<AlertRulesTab />);
    await waitFor(() => screen.getByText('High rate limit'));
    // Click the expand chevron (first button in the row)
    const expandButton = screen.getAllByRole('button')[0];
    await userEvent.click(expandButton);
    await waitFor(() => {
      expect(screen.getByText('My description')).toBeInTheDocument();
    });
  });

  it('delete confirms and calls deleteAlertRule', async () => {
    mockList.mockResolvedValue({ rules: [makeRule()] });
    vi.stubGlobal('confirm', vi.fn().mockReturnValue(true));
    wrap(<AlertRulesTab />);
    await waitFor(() => screen.getByTitle(/Delete/i));
    await userEvent.click(screen.getByTitle(/Delete/i));
    expect(mockDelete).toHaveBeenCalledWith('rule-1');
    vi.unstubAllGlobals();
  });

  it('shows ntfy channel badge', async () => {
    mockList.mockResolvedValue({
      rules: [makeRule({ channels: [{ type: 'ntfy', url: 'https://ntfy.sh/topic' }] })],
    });
    wrap(<AlertRulesTab />);
    await waitFor(() => {
      expect(screen.getByText('ntfy')).toBeInTheDocument();
    });
  });

  it('renders ntfy option in channel type selector', async () => {
    await openEditForm();

    // Click "Add channel"
    await userEvent.click(screen.getByText(/Add channel/i));

    // Check that ntfy option exists in the select
    const selects = screen.getAllByRole('combobox');
    const channelSelect = selects[selects.length - 1];
    const options = channelSelect.querySelectorAll('option');
    const optionValues = Array.from(options).map((o) => o.value);
    expect(optionValues).toContain('ntfy');
  });

  // ── Rule count badge ────────────────────────────────────────────

  it('shows rule count next to heading', async () => {
    mockList.mockResolvedValue({ rules: [makeRule(), makeRule({ id: 'rule-2', name: 'Rule 2' })] });
    wrap(<AlertRulesTab />);
    await waitFor(() => {
      expect(screen.getByText('(2)')).toBeInTheDocument();
    });
  });

  // ── Multiple channels ──────────────────────────────────────────

  it('shows multiple channel badges on a rule', async () => {
    mockList.mockResolvedValue({
      rules: [
        makeRule({
          channels: [
            { type: 'slack', url: 'https://hooks.slack.com/x' },
            { type: 'webhook', url: 'https://example.com/hook' },
          ],
        }),
      ],
    });
    wrap(<AlertRulesTab />);
    await waitFor(() => {
      expect(screen.getByText('slack')).toBeInTheDocument();
      expect(screen.getByText('webhook')).toBeInTheDocument();
    });
  });

  it('shows opsgenie channel badge', async () => {
    mockList.mockResolvedValue({
      rules: [makeRule({ channels: [{ type: 'opsgenie', routingKey: 'key' }] })],
    });
    wrap(<AlertRulesTab />);
    await waitFor(() => {
      expect(screen.getByText('opsgenie')).toBeInTheDocument();
    });
  });

  // ── Edit flow ──────────────────────────────────────────────────

  it('shows Edit button in expanded row details', async () => {
    mockList.mockResolvedValue({ rules: [makeRule({ description: 'Desc' })] });
    wrap(<AlertRulesTab />);
    await waitFor(() => screen.getByText('High rate limit'));

    const expandButton = screen.getAllByRole('button')[0];
    await userEvent.click(expandButton);

    await waitFor(() => {
      expect(screen.getByText('Edit')).toBeInTheDocument();
    });
  });

  it('clicking Edit shows the edit form in expanded row', async () => {
    mockList.mockResolvedValue({ rules: [makeRule({ description: 'Desc' })] });
    wrap(<AlertRulesTab />);
    await waitFor(() => screen.getByText('High rate limit'));

    const expandButton = screen.getAllByRole('button')[0];
    await userEvent.click(expandButton);
    await waitFor(() => screen.getByText('Edit'));

    await userEvent.click(screen.getByText('Edit'));
    await waitFor(() => {
      expect(screen.getByDisplayValue('High rate limit')).toBeInTheDocument();
      expect(screen.getByDisplayValue('security.rateLimitHitsTotal')).toBeInTheDocument();
    });
  });

  // ── Cooldown display ───────────────────────────────────────────

  it('shows cooldown in expanded details', async () => {
    mockList.mockResolvedValue({ rules: [makeRule({ cooldownSeconds: 600 })] });
    wrap(<AlertRulesTab />);
    await waitFor(() => screen.getByText('High rate limit'));

    const expandButton = screen.getAllByRole('button')[0];
    await userEvent.click(expandButton);

    await waitFor(() => {
      expect(screen.getByText(/600s/)).toBeInTheDocument();
    });
  });

  // ── lastFiredAt display ────────────────────────────────────────

  it('shows last fired date when available', async () => {
    mockList.mockResolvedValue({
      rules: [makeRule({ lastFiredAt: 1700000000000 })],
    });
    wrap(<AlertRulesTab />);
    await waitFor(() => screen.getByText('High rate limit'));

    const expandButton = screen.getAllByRole('button')[0];
    await userEvent.click(expandButton);

    await waitFor(() => {
      expect(screen.getByText(/Last fired:/)).toBeInTheDocument();
    });
  });

  // ── Operator display ──────────────────────────────────────────

  it('shows operator symbol for rule', async () => {
    mockList.mockResolvedValue({ rules: [makeRule({ operator: 'gte', threshold: 20 })] });
    wrap(<AlertRulesTab />);
    await waitFor(() => {
      // ≥ symbol for gte
      expect(screen.getByText('\u2265')).toBeInTheDocument();
      expect(screen.getByText('20')).toBeInTheDocument();
    });
  });

  // ── Add channel and remove channel ─────────────────────────────

  it('adds and removes a channel in the form', async () => {
    await openEditForm();

    // Add a channel
    await userEvent.click(screen.getByText(/Add channel/i));
    const selects = screen.getAllByRole('combobox');
    expect(selects.length).toBeGreaterThan(0);

    // Remove the channel - the trash button inside the channel row
    const removeButtons = screen
      .getAllByRole('button')
      .filter((btn) => btn.querySelector('svg') && btn.classList.contains('text-destructive'));
    expect(removeButtons.length).toBeGreaterThan(0);
    await userEvent.click(removeButtons[removeButtons.length - 1]);
    // Channel should be removed
    const selectsAfter = screen.queryAllByRole('combobox');
    expect(selectsAfter.length).toBeLessThan(selects.length);
  });

  // ── Delete cancelled ───────────────────────────────────────────

  it('does not delete rule when confirm is cancelled', async () => {
    mockList.mockResolvedValue({ rules: [makeRule()] });
    vi.stubGlobal('confirm', vi.fn().mockReturnValue(false));
    wrap(<AlertRulesTab />);
    await waitFor(() => screen.getByTitle(/Delete/i));
    await userEvent.click(screen.getByTitle(/Delete/i));
    expect(mockDelete).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
