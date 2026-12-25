// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { RateLimitingTab } from './RateLimitingTab';
import { mockServer, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';

const valueOf = (label: string) => screen.getByText(label).nextElementSibling;

describe('Rate limiting', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows what the server does not count as not available, not as 0', async () => {
    mockServer({
      'GET /metrics': {
        security: {
          rateLimitHitsTotal: null,
          blockedRequestsTotal: null,
          injectionAttemptsTotal: null,
          permissionDenialsTotal: 0,
        },
      },
    });
    renderWithQuery(<RateLimitingTab />);

    await vi.waitFor(() => {
      expect(valueOf('Permission Denials')).toHaveTextContent('0');
    });
    for (const label of ['Rate Limit Hits', 'Blocked Requests', 'Injection Attempts']) {
      expect(valueOf(label), label).toHaveTextContent('not available');
    }
  });

  it('says that the metrics could not be loaded', async () => {
    mockServer({ 'GET /metrics': reply(503, { error: 'Database not available' }) });
    renderWithQuery(<RateLimitingTab />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(screen.queryByText('0')).not.toBeInTheDocument();
  });
});
