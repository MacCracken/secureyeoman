// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConnectorsPanel } from './ConnectorsPanel';
import { KbScopeProvider } from './KnowledgeBaseContext';

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    fetchPersonalities: vi.fn(),
    ingestText: vi.fn(),
  };
});

import * as api from '../../api/client';
import type { KbDocument } from '../../types';

const mockFetchPersonalities = vi.mocked(api.fetchPersonalities);

function createQC() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
}

function renderPanel(scope: 'personality' | 'organization' = 'personality') {
  return render(
    <QueryClientProvider client={createQC()}>
      <KbScopeProvider value={scope}>
        <ConnectorsPanel />
      </KbScopeProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFetchPersonalities.mockResolvedValue({
    personalities: [{ id: 'p-1', name: 'FRIDAY' } as any],
  });
});

describe('ConnectorsPanel', () => {
  it('says what the server cannot do instead of offering it', () => {
    renderPanel();
    expect(
      screen.getByText(/web pages, GitHub wikis and Mneme notes is not available/)
    ).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  async function paste() {
    await userEvent.type(screen.getByPlaceholderText('Title *'), 'Policy');
    await userEvent.type(screen.getByPlaceholderText(/Paste or type/), 'Be kind.');
    await userEvent.click(screen.getByText('Add to Knowledge Base'));
  }

  it('stores a text of the organization as a shared one', async () => {
    vi.mocked(api.ingestText).mockResolvedValue({
      document: { title: 'Policy', status: 'ready' } as KbDocument,
    });
    renderPanel('organization');
    await paste();
    expect(await screen.findByRole('status')).toHaveTextContent('Added: Policy');
    expect(api.ingestText).toHaveBeenCalledWith('Be kind.', 'Policy', {
      personalityId: undefined,
      visibility: 'shared',
    });
    expect(screen.getByPlaceholderText('Title *')).toHaveValue('');
  });

  it('keeps a text that was not stored, and shows why', async () => {
    vi.mocked(api.ingestText).mockResolvedValue({
      document: { title: 'Policy', status: 'error', errorMessage: 'No chunk stored' } as KbDocument,
    });
    renderPanel();
    await paste();
    expect(await screen.findByRole('alert')).toHaveTextContent('No chunk stored');
    expect(screen.getByPlaceholderText(/Paste or type/)).toHaveValue('Be kind.');
  });

  it('renders Paste Text section', async () => {
    renderPanel();
    await waitFor(() => {
      expect(screen.getByText(/Paste Text/i)).toBeInTheDocument();
    });
  });

  it('shows personality option in selects', async () => {
    renderPanel();
    await waitFor(() => {
      const options = screen.getAllByText('FRIDAY');
      expect(options.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('shows Global option in selects', async () => {
    renderPanel();
    await waitFor(() => {
      const globals = screen.getAllByText(/Global/);
      expect(globals.length).toBeGreaterThanOrEqual(1);
    });
  });
});
