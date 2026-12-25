// @vitest-environment jsdom
/** The tab against a core without memory audits (crates/sy-core/src/routes/brain.rs). */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MemoryHealthTab from './MemoryHealthTab';
import { mockServer } from '../../test/mock-server';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('MemoryHealthTab', () => {
  it('shows how much there is, though the server has no audits', async () => {
    mockServer({
      'GET /brain/stats': {
        stats: {
          memories: { total: 4, byType: { semantic: 4 } },
          knowledge: { total: 3 },
          skills: { total: 1 },
        },
      },
    });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryHealthTab />
      </QueryClientProvider>
    );
    expect(
      (await screen.findByText('Total Memories')).parentElement?.parentElement
    ).toHaveTextContent('Total Memories4');
    expect(screen.getByText('Total Knowledge').parentElement?.parentElement).toHaveTextContent(
      'Total Knowledge3'
    );
  });
});
