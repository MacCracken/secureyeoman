// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MnemeExplorer } from './MnemeExplorer';

vi.mock('../WebGLGraph', () => ({ WebGLGraph: () => null }));

const note = { id: 'n1', title: 'Gardening', path: 'home/gardening.md', updated_at: '' };

describe('MnemeExplorer', () => {
  let answers: Record<string, () => Response>;

  beforeEach(() => {
    answers = {
      '/v1/notes': () => Response.json([note]),
      '/v1/tags': () => Response.json([]),
      '/v1/search': () => Response.json({ results: [] }),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => Promise.resolve(answers[new URL(url).pathname]()))
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderExplorer() {
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MnemeExplorer />
      </QueryClientProvider>
    );
  }

  const search = (text: string) =>
    userEvent.type(screen.getByPlaceholderText('Search Mneme notes...'), text);

  it('shows the notes until a search is active, and only the hits afterwards', async () => {
    answers['/v1/search'] = () =>
      Response.json({ results: [{ note_id: 'n2', title: 'Kubernetes', snippet: '', score: 1 }] });
    renderExplorer();
    expect(await screen.findByText('Gardening')).toBeInTheDocument();
    await search('k');
    expect(screen.getByText('Gardening')).toBeInTheDocument();
    await search('ube');
    expect(await screen.findByText('Kubernetes')).toBeInTheDocument();
    expect(screen.queryByText('Gardening')).not.toBeInTheDocument();
  });

  it('says that a search found nothing instead of listing every note', async () => {
    renderExplorer();
    await screen.findByText('Gardening');
    await search('kubernetes');
    expect(await screen.findByText('No results found.')).toBeInTheDocument();
    expect(screen.queryByText('Gardening')).not.toBeInTheDocument();
  });

  it('reports a failed search, and a Mneme that does not answer, as errors', async () => {
    answers['/v1/search'] = () => new Response('', { status: 500 });
    renderExplorer();
    await screen.findByText('Gardening');
    await search('kubernetes');
    expect(await screen.findByRole('alert')).toHaveTextContent('Mneme 500');
    expect(screen.queryByText('Gardening')).not.toBeInTheDocument();
    expect(screen.queryByText('No results found.')).not.toBeInTheDocument();
  });

  it('does not call an unreachable Mneme empty', async () => {
    answers['/v1/notes'] = () => new Response('', { status: 503 });
    renderExplorer();
    expect(await screen.findByRole('alert')).toHaveTextContent('Mneme 503');
    expect(screen.queryByText('No notes in Mneme.')).not.toBeInTheDocument();
  });
});
