// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { WebScraperConfigPage } from './WebScraperConfigPage';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    fetchMcpConfig: vi.fn(),
    updateMcpConfig: vi.fn(),
  };
});

import * as api from '../api/client';

const mockFetchMcpConfig = vi.mocked(api.fetchMcpConfig);
const mockUpdateMcpConfig = vi.mocked(api.updateMcpConfig);

function createQC() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
}

function renderPage(embedded?: boolean) {
  return render(
    <QueryClientProvider client={createQC()}>
      <WebScraperConfigPage embedded={embedded} />
    </QueryClientProvider>
  );
}

describe('WebScraperConfigPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdateMcpConfig.mockResolvedValue(undefined as any);
  });

  it('shows disabled warning when web is not enabled', async () => {
    mockFetchMcpConfig.mockResolvedValue({ exposeWeb: false, exposeWebScraping: false } as any);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/Web scraping tools are not enabled/)).toBeInTheDocument();
    });
  });

  it('shows heading when not embedded and disabled', async () => {
    mockFetchMcpConfig.mockResolvedValue({ exposeWeb: false } as any);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('Web Scraper Configuration')).toBeInTheDocument();
    });
  });

  it('does not show heading when embedded and disabled', async () => {
    mockFetchMcpConfig.mockResolvedValue({ exposeWeb: false } as any);
    renderPage(true);
    await waitFor(() => {
      expect(screen.getByText(/not enabled/)).toBeInTheDocument();
    });
    expect(screen.queryByText('Web Scraper Configuration')).not.toBeInTheDocument();
  });

  it('shows config when web scraping is enabled', async () => {
    mockFetchMcpConfig.mockResolvedValue({
      exposeWeb: true,
      exposeWebScraping: true,
      exposeWebSearch: false,
      allowedUrls: [],
      webRateLimitPerMinute: 10,
      proxyEnabled: false,
      proxyProviders: [],
      proxyStrategy: 'round-robin',
      proxyDefaultCountry: '',
    } as any);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('URL Allowlist')).toBeInTheDocument();
    });
  });

  it('shows stat cards with enabled/disabled state', async () => {
    mockFetchMcpConfig.mockResolvedValue({
      exposeWeb: true,
      exposeWebScraping: true,
      exposeWebSearch: true,
      proxyEnabled: true,
      allowedUrls: [],
    } as any);
    renderPage();
    await waitFor(() => {
      expect(screen.getAllByText('Enabled').length).toBeGreaterThanOrEqual(2);
    });
  });

  it('shows empty URL allowlist message', async () => {
    mockFetchMcpConfig.mockResolvedValue({
      exposeWeb: true,
      allowedUrls: [],
    } as any);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/No URL restrictions/)).toBeInTheDocument();
    });
  });

  it('shows existing URLs in allowlist', async () => {
    mockFetchMcpConfig.mockResolvedValue({
      exposeWeb: true,
      allowedUrls: ['https://example.com', 'https://test.io'],
    } as any);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('https://example.com')).toBeInTheDocument();
      expect(screen.getByText('https://test.io')).toBeInTheDocument();
    });
  });

  it('adds URL when Add button is clicked', async () => {
    mockFetchMcpConfig.mockResolvedValue({
      exposeWeb: true,
      allowedUrls: [],
    } as any);
    renderPage();
    await waitFor(() => {
      expect(screen.getByPlaceholderText('https://example.com/*')).toBeInTheDocument();
    });
    fireEvent.change(screen.getByPlaceholderText('https://example.com/*'), {
      target: { value: 'https://new.com' },
    });
    fireEvent.click(screen.getByText('Add'));
    await waitFor(() => {
      expect(mockUpdateMcpConfig).toHaveBeenCalled();
      expect(mockUpdateMcpConfig.mock.calls[0][0]).toEqual({ allowedUrls: ['https://new.com'] });
    });
  });

  it('offers no editing when the stored list could not be loaded', async () => {
    mockFetchMcpConfig.mockRejectedValue(new Error('HTTP 503'));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 503');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByText(/not enabled/)).not.toBeInTheDocument();
  });

  it('says so when a URL was not saved, and keeps what was typed', async () => {
    mockFetchMcpConfig.mockResolvedValue({ exposeWeb: true, allowedUrls: [] } as any);
    mockUpdateMcpConfig.mockRejectedValue(new Error('HTTP 500'));
    renderPage();
    const input = await screen.findByPlaceholderText('https://example.com/*');
    fireEvent.change(input, { target: { value: 'https://new.com' } });
    fireEvent.click(screen.getByText('Add'));
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 500');
    expect(input).toHaveValue('https://new.com');
  });

  it('keeps a URL that was just added when the next one is added', async () => {
    let stored = { exposeWeb: true, allowedUrls: [] as string[] };
    mockFetchMcpConfig
      .mockResolvedValueOnce(stored as any)
      // The reload after a change takes longer than the next change.
      .mockReturnValue(new Promise(() => {}));
    mockUpdateMcpConfig.mockImplementation((change) => {
      stored = { ...stored, ...change } as typeof stored;
      return Promise.resolve(stored as any);
    });
    renderPage();
    const input = await screen.findByPlaceholderText('https://example.com/*');
    for (const url of ['https://a.com', 'https://b.com']) {
      fireEvent.change(input, { target: { value: url } });
      fireEvent.click(screen.getByText('Add'));
      expect(await screen.findByText(url)).toBeInTheDocument();
    }
    expect(stored.allowedUrls).toEqual(['https://a.com', 'https://b.com']);
  });

  it('still offers to save the other settings after a URL was added', async () => {
    let stored = { exposeWeb: true, allowedUrls: [] as string[], webRateLimitPerMinute: 10 };
    mockFetchMcpConfig.mockImplementation(() => Promise.resolve(stored as any));
    mockUpdateMcpConfig.mockImplementation((change) => {
      stored = { ...stored, ...change } as typeof stored;
      return Promise.resolve(stored as any);
    });
    renderPage();
    fireEvent.change(await screen.findByRole('spinbutton'), { target: { value: '25' } });
    fireEvent.change(screen.getByPlaceholderText('https://example.com/*'), {
      target: { value: 'https://a.com' },
    });
    fireEvent.click(screen.getByText('Add'));
    expect(await screen.findByText('https://a.com')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Save Settings'));
    await waitFor(() => {
      expect(screen.queryByText('Save Settings')).not.toBeInTheDocument();
    });
    expect(stored).toMatchObject({ allowedUrls: ['https://a.com'], webRateLimitPerMinute: 25 });
  });
});
