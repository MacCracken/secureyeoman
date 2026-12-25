// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { KnowledgeHealthPanel } from './KnowledgeHealthPanel';
import { KbScopeProvider, type KbScope } from './KnowledgeBaseContext';

/** A row of GET /api/v1/brain/documents (crates/sy-core/src/routes/brain.rs) */
const doc = (id: string, over: object = {}) => ({
  id,
  personalityId: null,
  title: id,
  filename: null,
  format: 'md',
  sourceUrl: null,
  visibility: 'private',
  status: 'ready',
  chunkCount: 10,
  errorMessage: null,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  ...over,
});

let answer: () => Response;
let asked: string[];

beforeEach(() => {
  asked = [];
  answer = () =>
    Response.json({
      documents: [
        doc('a'),
        doc('b', { chunkCount: 5 }),
        doc('c', { format: 'txt', status: 'processing', chunkCount: 0 }),
        doc('d', { format: 'txt', status: 'error', chunkCount: 0, errorMessage: 'No chunk' }),
      ],
      total: 4,
    });
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      if (url.startsWith('/api/v1/soul/personalities')) {
        return Promise.resolve(Response.json({ personalities: [{ id: 'p-1', name: 'FRIDAY' }] }));
      }
      asked.push(url);
      return Promise.resolve(answer());
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderPanel(scope: KbScope = 'personality') {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <KbScopeProvider value={scope}>
        <KnowledgeHealthPanel />
      </KbScopeProvider>
    </QueryClientProvider>
  );
}

const figureOf = (label: string) => screen.getByText(label).nextElementSibling!.textContent;

describe('KnowledgeHealthPanel', () => {
  it('counts the documents that the server lists', async () => {
    renderPanel();
    await screen.findByText('Documents');
    expect(asked).toEqual(['/api/v1/brain/documents']);
    expect(['Documents', 'Chunks', 'In Progress', 'Failed'].map(figureOf)).toEqual([
      '4',
      '15',
      '1',
      '1',
    ]);
    expect(screen.getByText('md').parentElement).toHaveTextContent('md2');
    expect(screen.getByText('txt').parentElement).toHaveTextContent('txt2');
    expect(screen.getByText(/does not record the searches/)).toBeInTheDocument();
  });

  it('counts the documents of one personality', async () => {
    renderPanel();
    await screen.findByRole('option', { name: 'FRIDAY' });
    await userEvent.selectOptions(screen.getByLabelText('Personality:'), 'p-1');
    await screen.findByText('Documents');
    expect(asked.at(-1)).toBe('/api/v1/brain/documents?personalityId=p-1');
  });

  it('counts only shared documents for the organization', async () => {
    renderPanel('organization');
    await screen.findByText('Documents');
    expect(asked).toEqual(['/api/v1/brain/documents?visibility=shared']);
    expect(screen.queryByLabelText('Personality:')).not.toBeInTheDocument();
  });

  it('says when there are more documents than it counts', async () => {
    answer = () => Response.json({ documents: [doc('a')], total: 1001 });
    renderPanel();
    await screen.findByText('Documents');
    expect(figureOf('Documents')).toBe('1001');
    expect(screen.getByText(/newest documents only \(1\)/)).toBeInTheDocument();
  });

  it('does not show a failed request as an empty knowledge base', async () => {
    answer = () => Response.json({ error: 'Database not available' }, { status: 503 });
    renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(screen.queryByText('Documents')).not.toBeInTheDocument();
  });
});
