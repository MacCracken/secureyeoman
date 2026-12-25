// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SimilaritySearch } from './SimilaritySearch';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    searchSimilar: vi.fn(),
  };
});

import * as api from '../api/client';

const mockSearchSimilar = vi.mocked(api.searchSimilar);

function createQC() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
}

function renderSearch() {
  return render(
    <QueryClientProvider client={createQC()}>
      <SimilaritySearch />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSearchSimilar.mockResolvedValue({ results: [] } as any);
});

describe('SimilaritySearch', () => {
  it('renders Semantic Search heading', () => {
    renderSearch();
    expect(screen.getByText('Semantic Search')).toBeInTheDocument();
  });

  it('shows search input', () => {
    renderSearch();
    const input = screen.getByPlaceholderText(/search/i);
    expect(input).toBeInTheDocument();
  });

  it('shows search submit button', () => {
    renderSearch();
    // There should be a submit button in the form
    const buttons = screen.getAllByRole('button');
    expect(buttons.length).toBeGreaterThanOrEqual(1);
  });

  it('shows settings toggle button', () => {
    renderSearch();
    // The SlidersHorizontal icon button
    const buttons = screen.getAllByRole('button');
    expect(buttons.length).toBeGreaterThanOrEqual(2);
  });

  it('shows the text and the kind of what was found', async () => {
    mockSearchSimilar.mockResolvedValue({
      results: [
        {
          id: 'm1',
          score: 0.91,
          content: 'The deploy runs on Fridays',
          metadata: { type: 'memory', memoryType: 'semantic' },
        },
        {
          id: 'k1',
          score: 0.72,
          content: 'Rollbacks need a ticket',
          metadata: { type: 'knowledge', topic: 'runbook' },
        },
      ],
    });
    renderSearch();
    fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'deploy' } });
    fireEvent.submit(screen.getByPlaceholderText(/search/i));

    expect(await screen.findByText('The deploy runs on Fridays')).toBeInTheDocument();
    expect(screen.getByText('Memory')).toBeInTheDocument();
    expect(screen.getByText('semantic')).toBeInTheDocument();
    expect(screen.getByText('Rollbacks need a ticket')).toBeInTheDocument();
    expect(screen.getByText('Knowledge')).toBeInTheDocument();
    expect(screen.getByText('runbook')).toBeInTheDocument();
  });

  it('shows no results initially', () => {
    renderSearch();
    expect(screen.queryByText(/score/i)).not.toBeInTheDocument();
  });
});
