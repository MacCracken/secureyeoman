// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { VectorMemoryExplorerPage } from './VectorMemoryExplorerPage';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    fetchMemories: vi.fn(),
    fetchKnowledge: vi.fn(),
    fetchPersonalities: vi.fn(),
    searchMemories: vi.fn(),
    addMemory: vi.fn(),
    deleteMemory: vi.fn(),
    deleteKnowledge: vi.fn(),
    reindexBrain: vi.fn(),
  };
});

vi.mock('./knowledge/KnowledgeBaseTab', () => ({
  KnowledgeBaseTab: () => <div data-testid="kb-tab">KnowledgeBaseTab</div>,
}));

vi.mock('./brain/MemoryHealthTab', () => ({
  default: () => <div data-testid="health-tab">MemoryHealthTab</div>,
}));

vi.mock('./brain/AuditScheduleConfig', () => ({
  default: () => <div data-testid="audit-tab">AuditScheduleConfig</div>,
}));

import * as api from '../api/client';

const mockFetchMemories = vi.mocked(api.fetchMemories);
const mockFetchKnowledge = vi.mocked(api.fetchKnowledge);
const mockFetchPersonalities = vi.mocked(api.fetchPersonalities);
const mockSearchMemories = vi.mocked(api.searchMemories);

function createQC() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
}

function renderPage(props?: { embedded?: boolean }) {
  return render(
    <QueryClientProvider client={createQC()}>
      <VectorMemoryExplorerPage {...props} />
    </QueryClientProvider>
  );
}

const MEMORY = {
  id: 'mem-1',
  personalityId: 'p-1',
  type: 'semantic' as const,
  content: 'The user prefers dark mode',
  source: 'conversation',
  importance: 0.8,
  accessCount: 5,
  lastAccessedAt: 1700000000000,
  createdAt: 1700000000000,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockFetchPersonalities.mockResolvedValue({
    personalities: [{ id: 'p-1', name: 'FRIDAY' } as any],
  });
  mockFetchMemories.mockResolvedValue({ memories: [MEMORY] } as any);
  mockFetchKnowledge.mockResolvedValue({ knowledge: [] });
  mockSearchMemories.mockResolvedValue([]);
});

describe('VectorMemoryExplorerPage', () => {
  it('renders Semantic Search tab', async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getAllByText(/Semantic Search/).length).toBeGreaterThanOrEqual(1);
    });
  });

  it('shows Memories tab with count', async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/Memories \(/)).toBeInTheDocument();
    });
  });

  it('shows Knowledge tab with count', async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/Knowledge \(/)).toBeInTheDocument();
    });
  });

  it('shows Add Entry tab', async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/Add Entry/)).toBeInTheDocument();
    });
  });

  it('shows search input on default Search tab', async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByPlaceholderText(/search/i)).toBeInTheDocument();
    });
  });

  it('switches to Memories tab and shows memory content', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/Memories \(/)).toBeInTheDocument();
    });
    await user.click(screen.getByText(/Memories \(/));
    await waitFor(() => {
      expect(screen.getByText(/dark mode/)).toBeInTheDocument();
    });
  });

  it('shows personality filter', async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/FRIDAY/)).toBeInTheDocument();
    });
  });

  it('switches to Documents tab', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('Documents')).toBeInTheDocument();
    });
    await user.click(screen.getByText('Documents'));
    await waitFor(() => {
      expect(screen.getByTestId('kb-tab')).toBeInTheDocument();
    });
  });

  it('renders in embedded mode', async () => {
    renderPage({ embedded: true });
    await waitFor(() => {
      expect(screen.getByPlaceholderText(/search/i)).toBeInTheDocument();
    });
  });

  async function search(text: string, type?: string) {
    const user = userEvent.setup();
    if (type) await user.selectOptions(screen.getAllByRole('combobox')[1], type);
    await user.type(screen.getByPlaceholderText(/search/i), text);
    await user.click(screen.getByText('Search'));
  }

  const ENTRY = {
    id: 'k-1',
    personalityId: null,
    topic: 'theme',
    content: 'Dark themes save power',
    source: 'user',
    confidence: 0.8,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  };

  it('finds memories and knowledge, and tells how', async () => {
    renderPage();
    mockSearchMemories.mockResolvedValue([
      { ...MEMORY, _matchSource: 'Hybrid' },
      { ...MEMORY, id: 'mem-2', type: 'episodic', content: 'Asked for a theme' },
    ]);
    mockFetchKnowledge.mockResolvedValue({ knowledge: [ENTRY] });
    await search('dark mode');

    const rows = (await screen.findAllByRole('row')).slice(1);
    expect(rows.map((row) => [...row.children].map((cell) => cell.textContent))).toEqual([
      ['Semantic', 'The user prefers dark mode', 'Meaning and words'],
      ['Episodic', 'Asked for a theme', 'Words'],
      ['Knowledge: theme', 'Dark themes save power', 'Words'],
    ]);
    expect(mockSearchMemories).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'dark mode', limit: 20 })
    );
    expect(mockFetchKnowledge).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: 'dark mode', limit: 20 })
    );
  });

  it('asks only for what is wanted', async () => {
    renderPage();
    await search('dark mode', 'knowledge');
    expect(await screen.findByText('No similar entries found.')).toBeInTheDocument();
    expect(mockSearchMemories).not.toHaveBeenCalled();
    expect(mockFetchKnowledge).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: 'dark mode' })
    );
  });

  it('shows the results of the last search, not of the slowest', async () => {
    const answers: Array<(hits: (typeof MEMORY)[]) => void> = [];
    mockSearchMemories.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    renderPage();
    await search('dark{enter}');
    await userEvent.type(screen.getByPlaceholderText(/search/i), ' mode{enter}');
    expect(mockSearchMemories.mock.calls.map(([wanted]) => wanted.query)).toEqual([
      'dark',
      'dark mode',
    ]);
    answers[1]([{ ...MEMORY, content: 'the newer answer' }]);
    expect(await screen.findByText('the newer answer')).toBeInTheDocument();
    await act(async () => {
      answers[0]([{ ...MEMORY, content: 'the older answer' }]);
    });
    expect(screen.getByText('the newer answer')).toBeInTheDocument();
    expect(screen.queryByText('the older answer')).not.toBeInTheDocument();
  });

  it('drops a search when another personality is chosen', async () => {
    let answer: (hits: (typeof MEMORY)[]) => void = () => {};
    mockSearchMemories.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    renderPage();
    await screen.findByRole('option', { name: 'FRIDAY' });
    await search('dark mode');
    expect(screen.getByRole('button', { name: 'Search' })).toBeDisabled();
    await userEvent.selectOptions(screen.getAllByRole('combobox')[0], 'p-1');
    expect(screen.getByRole('button', { name: 'Search' })).toBeEnabled();
    await act(async () => {
      answer([MEMORY]);
    });
    expect(screen.queryByText('The user prefers dark mode')).not.toBeInTheDocument();
  });

  it('shows why a search failed', async () => {
    mockSearchMemories.mockRejectedValue(new Error('Connection failed'));
    renderPage();
    await search('test');
    expect(await screen.findByRole('alert')).toHaveTextContent('Connection failed');
    expect(screen.queryByText('No similar entries found.')).not.toBeInTheDocument();
  });

  it('does not show a failed request as an empty memory', async () => {
    mockFetchMemories.mockRejectedValue(new Error('Database not available'));
    mockFetchKnowledge.mockRejectedValue(new Error('No database'));
    renderPage();
    await userEvent.click(await screen.findByText('Memories (-)'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(screen.queryByText(/No memories stored/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByText('Knowledge (-)'));
    expect(await screen.findByRole('alert')).toHaveTextContent('No database');
    expect(screen.queryByText(/No knowledge entries/)).not.toBeInTheDocument();
  });

  it('shows why an entry was not deleted', async () => {
    vi.mocked(api.deleteMemory).mockRejectedValue(new Error('Memory not found'));
    renderPage();
    await userEvent.click(await screen.findByText('Memories (1)'));
    await userEvent.click(await screen.findByText(/dark mode/));
    await userEvent.click(screen.getByText('Delete'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not deleted: Memory not found');
    expect(screen.getByText('conversation')).toBeInTheDocument();
  });

  it('says that there are more memories than it lists', async () => {
    mockFetchMemories.mockResolvedValue({
      memories: Array.from({ length: 100 }, (_, i) => ({ ...MEMORY, id: `mem-${i}` })),
    });
    renderPage();
    await userEvent.click(await screen.findByText('Memories (100+)'));
    expect(screen.getByText(/Only the 100 newest are listed/)).toBeInTheDocument();
  });

  it('shows what the server answers to a reindexing', async () => {
    vi.mocked(api.reindexBrain).mockResolvedValueOnce({
      message: 'Reindexing started',
      memoriesCount: 2,
      knowledgeCount: 1,
    });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Reindex' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Reindexing started (3 waiting)');

    vi.mocked(api.reindexBrain).mockRejectedValueOnce(
      new Error('Semantic search is not available: no embedding provider')
    );
    await userEvent.click(screen.getByRole('button', { name: 'Reindex' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no embedding provider');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('switches to Knowledge tab and shows empty state', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/Knowledge \(/)).toBeInTheDocument();
    });
    await user.click(screen.getByText(/Knowledge \(/));
    await waitFor(() => {
      expect(screen.getByText(/No knowledge entries/)).toBeInTheDocument();
    });
  });

  it('shows knowledge entries when data exists', async () => {
    mockFetchKnowledge.mockResolvedValue({
      knowledge: [
        {
          id: 'k-1',
          personalityId: 'p-1',
          topic: 'company-info',
          content: 'SecureYeoman is a security platform',
          source: 'manual',
          confidence: 0.9,
          createdAt: 1700000000000,
        },
      ],
    } as any);

    const user = userEvent.setup();
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/Knowledge \(/)).toBeInTheDocument();
    });
    await user.click(screen.getByText(/Knowledge \(/));
    await waitFor(() => {
      expect(screen.getByText('company-info')).toBeInTheDocument();
    });
  });

  it('switches to Add Entry tab and shows form', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/Add Entry/)).toBeInTheDocument();
    });
    await user.click(screen.getByText(/Add Entry/));
    await waitFor(() => {
      expect(screen.getByText('Add Memory')).toBeInTheDocument();
    });
  });

  it('expands memory item on click', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/Memories \(/)).toBeInTheDocument();
    });
    await user.click(screen.getByText(/Memories \(/));
    await waitFor(() => {
      expect(screen.getByText(/dark mode/)).toBeInTheDocument();
    });
    // Click on the memory row to expand it
    await user.click(screen.getByText(/dark mode/));
    await waitFor(() => {
      expect(screen.getByText('Source:')).toBeInTheDocument();
      expect(screen.getByText('conversation')).toBeInTheDocument();
    });
  });

  it('shows Memory Health tab', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('Memory Health')).toBeInTheDocument();
    });
    await user.click(screen.getByText('Memory Health'));
    await waitFor(() => {
      expect(screen.getByTestId('health-tab')).toBeInTheDocument();
    });
  });

  it('shows personality scope message when personality selected', async () => {
    const { fireEvent } = await import('@testing-library/react');
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/FRIDAY/)).toBeInTheDocument();
    });
    const selects = screen.getAllByRole('combobox');
    fireEvent.change(selects[0], { target: { value: 'p-1' } });
    await waitFor(() => {
      expect(screen.getByText(/Showing memories scoped to/)).toBeInTheDocument();
    });
  });

  it('shows empty memories state', async () => {
    mockFetchMemories.mockResolvedValue({ memories: [] } as any);
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/Memories \(/)).toBeInTheDocument();
    });
    await user.click(screen.getByText(/Memories \(/));
    await waitFor(() => {
      expect(screen.getByText(/No memories stored/)).toBeInTheDocument();
    });
  });

  it('shows memory type labels', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => {
      expect(screen.getByText(/Memories \(/)).toBeInTheDocument();
    });
    await user.click(screen.getByText(/Memories \(/));
    await waitFor(() => {
      expect(screen.getByText('Semantic')).toBeInTheDocument();
    });
  });
});
