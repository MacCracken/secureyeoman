// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuditChainTab } from './AuditChainTab';

vi.mock('../api/client', () => ({
  fetchAuditStats: vi.fn(),
}));

import * as api from '../api/client';

function renderTab() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={qc}>
      <AuditChainTab />
    </QueryClientProvider>
  );
  return qc;
}

describe('AuditChainTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.fetchAuditStats).mockResolvedValue({
      chainValid: true,
      totalEntries: 1234,
      lastVerification: Date.now(),
      dbSizeEstimateMb: 45.6,
    } as never);
  });

  it('should render Audit Chain heading', async () => {
    renderTab();
    expect(screen.getByText('Audit Chain')).toBeInTheDocument();
  });

  it('should show chain status as Valid', async () => {
    renderTab();
    await waitFor(() => {
      expect(screen.getByText('Valid')).toBeInTheDocument();
    });
  });

  it('should show total entries', async () => {
    renderTab();
    await waitFor(() => {
      expect(screen.getByText('1234')).toBeInTheDocument();
    });
  });

  it('should show database size', async () => {
    renderTab();
    await waitFor(() => {
      expect(screen.getByText('45.6 MB')).toBeInTheDocument();
    });
  });

  it('should show last verification time', async () => {
    renderTab();
    await waitFor(() => {
      expect(screen.getByText('Last Verification')).toBeInTheDocument();
    });
  });

  it('should show loading state', () => {
    vi.mocked(api.fetchAuditStats).mockReturnValue(new Promise(() => {}));
    renderTab();
    expect(screen.getByText('Loading audit stats...')).toBeInTheDocument();
  });

  it('shows what is wrong with an invalid chain, and offers no repair', async () => {
    vi.mocked(api.fetchAuditStats).mockResolvedValue({
      chainValid: false,
      totalEntries: 500,
      chainError: 'Hash mismatch at entry 42',
      chainBrokenAt: 'entry-42-abc',
    } as never);

    renderTab();
    await waitFor(() => {
      expect(screen.getByText('Invalid')).toBeInTheDocument();
    });
    expect(screen.getByText('Chain integrity failure detected')).toBeInTheDocument();
    expect(screen.getByText('Hash mismatch at entry 42')).toBeInTheDocument();
    expect(screen.getByText(/First broken entry: entry-42-abc/)).toBeInTheDocument();
    expect(screen.getByText(/The chain cannot be repaired/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('does not call a chain valid or broken when its status could not be read', async () => {
    vi.mocked(api.fetchAuditStats).mockRejectedValue(new Error('Database unavailable'));
    renderTab();
    expect(await screen.findByRole('alert')).toHaveTextContent(/unknown.*Database unavailable/);
    expect(screen.queryByText('Valid')).not.toBeInTheDocument();
    expect(screen.queryByText('Invalid')).not.toBeInTheDocument();
  });

  it('does not go on calling a chain valid that cannot be read any more', async () => {
    const qc = renderTab();
    expect(await screen.findByText('Valid')).toBeInTheDocument();
    vi.mocked(api.fetchAuditStats).mockRejectedValue(new Error('Database unavailable'));
    await act(() => qc.invalidateQueries());
    expect(await screen.findByRole('alert')).toHaveTextContent(/unknown.*Database unavailable/);
    expect(screen.queryByText('Valid')).not.toBeInTheDocument();
  });

  it('shows a chain that was not verified yet as unknown', async () => {
    vi.mocked(api.fetchAuditStats).mockResolvedValue({
      chainValid: null,
      totalEntries: 7,
      dbSizeEstimateMb: null,
    });
    renderTab();
    expect(await screen.findByText(/Unknown/)).toBeInTheDocument();
    expect(screen.getByText('7')).toBeInTheDocument();
    expect(screen.queryByText('Chain integrity failure detected')).not.toBeInTheDocument();
  });
});
