// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserAutomationPage } from './BrowserAutomationPage';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    fetchBrowserSessions: vi.fn(),
    closeBrowserSession: vi.fn(),
    fetchMcpConfig: vi.fn(),
  };
});

import * as api from '../api/client';

const mockFetchMcpConfig = vi.mocked(api.fetchMcpConfig);
const mockFetchBrowserSessions = vi.mocked(api.fetchBrowserSessions);

function createQC() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
}

function renderPage(embedded?: boolean) {
  return render(
    <QueryClientProvider client={createQC()}>
      <BrowserAutomationPage embedded={embedded} />
    </QueryClientProvider>
  );
}

describe('BrowserAutomationPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows disabled message when browser is not enabled', async () => {
    mockFetchMcpConfig.mockResolvedValue({ exposeBrowser: false } as any);
    mockFetchBrowserSessions.mockResolvedValue({ sessions: [], total: 0 } as any);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/Browser automation is currently disabled/)).toBeInTheDocument();
    });
  });

  it('shows heading when not embedded', async () => {
    mockFetchMcpConfig.mockResolvedValue({ exposeBrowser: false } as any);
    mockFetchBrowserSessions.mockResolvedValue({ sessions: [], total: 0 } as any);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('Browser Automation')).toBeInTheDocument();
    });
  });

  it('hides heading when embedded', async () => {
    mockFetchMcpConfig.mockResolvedValue({ exposeBrowser: false } as any);
    mockFetchBrowserSessions.mockResolvedValue({ sessions: [], total: 0 } as any);
    renderPage(true);
    await waitFor(() => {
      expect(screen.getByText(/currently disabled/)).toBeInTheDocument();
    });
    expect(screen.queryByText('Browser Automation')).not.toBeInTheDocument();
  });

  it('shows sessions when browser is enabled', async () => {
    mockFetchMcpConfig.mockResolvedValue({ exposeBrowser: true } as any);
    mockFetchBrowserSessions.mockResolvedValue({
      sessions: [
        {
          id: 'sess-1',
          status: 'active',
          url: 'https://example.com',
          title: 'Example',
          toolName: 'browser_navigate',
          createdAt: new Date().toISOString(),
        },
      ],
      total: 1,
    } as any);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('https://example.com')).toBeInTheDocument();
    });
  });

  it('shows empty state when no sessions', async () => {
    mockFetchMcpConfig.mockResolvedValue({ exposeBrowser: true } as any);
    mockFetchBrowserSessions.mockResolvedValue({ sessions: [], total: 0 } as any);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/No browser sessions/)).toBeInTheDocument();
    });
  });

  it('shows filter dropdowns', async () => {
    mockFetchMcpConfig.mockResolvedValue({ exposeBrowser: true } as any);
    mockFetchBrowserSessions.mockResolvedValue({ sessions: [], total: 0 } as any);
    renderPage();
    await waitFor(() => {
      expect(screen.getByDisplayValue('All Statuses')).toBeInTheDocument();
    });
  });

  it('does not show sessions that could not be loaded as none', async () => {
    mockFetchMcpConfig.mockResolvedValue({ exposeBrowser: true } as any);
    mockFetchBrowserSessions.mockRejectedValue(new Error('Database not available'));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The sessions could not be loaded: Database not available'
    );
    expect(screen.queryByText(/No browser sessions/)).not.toBeInTheDocument();
    expect(screen.getByText('Total Sessions').nextElementSibling).toHaveTextContent('-');
  });

  it('says why a session was not closed', async () => {
    mockFetchMcpConfig.mockResolvedValue({ exposeBrowser: true } as any);
    mockFetchBrowserSessions.mockResolvedValue({
      sessions: [
        {
          id: 's1',
          status: 'active',
          toolName: 'browser_click',
          createdAt: '2026-01-01T00:00:00Z',
        },
      ],
      total: 1,
    });
    vi.mocked(api.closeBrowserSession).mockRejectedValue(new Error('Session not found'));
    renderPage();
    await userEvent.click(await screen.findByText('s1'));
    await userEvent.click(screen.getByText('Close Session'));
    expect(
      await screen.findByText('The session was not closed: Session not found')
    ).toBeInTheDocument();
  });

  it('does not call browser automation disabled when that is not known', async () => {
    mockFetchMcpConfig.mockRejectedValue(new Error('HTTP 503'));
    mockFetchBrowserSessions.mockResolvedValue({ sessions: [], total: 0 } as any);
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 503');
    expect(screen.queryByText(/currently disabled/)).not.toBeInTheDocument();
  });
});
