// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import { mockServer, notImplemented, reply } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';
import { LiveTab } from './LiveTab';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('LiveTab', () => {
  it('says that the server has no training stream instead of showing zeros', async () => {
    const message = 'The training event stream is not implemented on this server yet';
    mockServer({
      'GET /training/stream': notImplemented(message),
      'GET /training/quality': [],
    });
    renderWithQuery(<LiveTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByText('Throughput')).not.toBeInTheDocument();
  });

  it('shows why the quality scores could not be loaded', async () => {
    mockServer({
      'GET /training/stream': () => new Promise(() => {}),
      'GET /training/quality': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<LiveTab />);
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Database not available')).toBeInTheDocument();
    expect(screen.queryByText(/No quality scores yet/)).not.toBeInTheDocument();
  });
});
