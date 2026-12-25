// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { KnowledgeBaseTab } from './KnowledgeBaseTab';

// ─── Mocks ────────────────────────────────────────────────────────────────────

vi.mock('../../api/client', () => ({
  fetchPersonalities: vi.fn().mockResolvedValue({ personalities: [{ id: 'p1', name: 'Alice' }] }),
  listDocuments: vi.fn().mockResolvedValue({
    documents: [
      {
        id: 'doc-1',
        title: 'Test Document',
        format: 'txt',
        status: 'ready',
        visibility: 'private',
        chunkCount: 3,
        personalityId: null,
        createdAt: 1000,
        updatedAt: 2000,
      },
    ],
    total: 1,
  }),
  deleteDocument: vi.fn().mockResolvedValue(undefined),
  ingestText: vi.fn().mockResolvedValue({
    document: {
      id: 'doc-4',
      title: 'Paste Title',
      status: 'ready',
      format: 'txt',
      chunkCount: 1,
      visibility: 'private',
    },
  }),
  getAccessToken: vi.fn().mockReturnValue(null),
}));

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <KnowledgeBaseTab />
    </QueryClientProvider>
  );
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('KnowledgeBaseTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the sub-tabs', () => {
    renderTab();
    expect(screen.getByRole('button', { name: /documents/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /add text/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /health/i })).toBeDefined();
  });

  it('offers Mneme where the page can reach it: not when the core serves it', () => {
    const { unmount } = renderTab();
    expect(screen.getByRole('button', { name: 'Mneme' })).toBeInTheDocument();
    unmount();
    vi.stubEnv('DEV', false);
    renderTab();
    expect(screen.queryByRole('button', { name: 'Mneme' })).not.toBeInTheDocument();
    vi.unstubAllEnvs();
  });

  it('shows DocumentsPanel by default', async () => {
    renderTab();
    await waitFor(() => {
      expect(screen.getByText('Test Document')).toBeDefined();
    });
  });

  it('DocumentsPanel shows document with ready status badge', async () => {
    renderTab();
    await waitFor(() => {
      expect(screen.getByText('Test Document')).toBeDefined();
    });
    expect(screen.getByText('ready')).toBeDefined();
  });

  it('DocumentsPanel shows chunk count', async () => {
    renderTab();
    await waitFor(() => {
      expect(screen.getByText(/3 chunks?/)).toBeDefined();
    });
  });

  it('ConnectorsPanel: ingest text on button click', async () => {
    const { ingestText } = await import('../../api/client');
    const user = userEvent.setup();
    renderTab();
    await user.click(screen.getByRole('button', { name: /add text/i }));

    await waitFor(() => screen.getByPlaceholderText(/Title \*/));

    await user.type(screen.getByPlaceholderText(/Title \*/), 'My Title');
    await user.type(screen.getByPlaceholderText(/Paste or type content/), 'Some content here');
    await user.click(screen.getByRole('button', { name: /add to knowledge base/i }));

    await waitFor(() => {
      expect(ingestText).toHaveBeenCalledWith('Some content here', 'My Title', expect.any(Object));
    });
  });

  it('switches to Health sub-tab and shows KPIs', async () => {
    const user = userEvent.setup();
    renderTab();
    await user.click(screen.getByRole('button', { name: /health/i }));
    await waitFor(() => {
      expect(screen.getByText('Chunks').nextElementSibling).toHaveTextContent('3');
    });
  });

  it('DocumentsPanel delete button calls deleteDocument', async () => {
    const { deleteDocument } = await import('../../api/client');
    const user = userEvent.setup();
    renderTab();
    // Wait for the document list to render
    await waitFor(() => screen.getByText('Test Document'));

    // The delete button uses title="Delete document"
    const deleteBtn = await waitFor(() => screen.getByTitle('Delete document'));
    await user.click(deleteBtn);

    // After mutation fires, deleteDocument should be called (TQ v5 passes context as 2nd arg)
    expect(deleteDocument).toHaveBeenCalledWith('doc-1', expect.any(Object));
  });

  it('DocumentsPanel shows empty state when no documents', async () => {
    const { listDocuments } = await import('../../api/client');
    vi.mocked(listDocuments).mockResolvedValueOnce({ documents: [], total: 0 });
    renderTab();

    await waitFor(() => {
      expect(screen.getByText(/No documents ingested yet/)).toBeDefined();
    });
  });
});
