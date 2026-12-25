// @vitest-environment jsdom
/** The page against the answers of crates/sy-core/src/routes/multimodal.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen } from '@testing-library/react';
import { MultimodalPage } from './MultimodalPage';
import { mockServer, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';

const down = reply(503, { error: 'Database not available' });
const none = { available: [], configured: [], active: null, metadata: {} };
const routes = {
  'GET /security/policy': { allowMultimodal: true },
  'GET /multimodal/config': { enabled: false, providers: { vision: none, tts: none, stt: none } },
  'GET /multimodal/jobs': { jobs: [], total: 0 },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('MultimodalPage', () => {
  it('says that no provider is connected and that there are no jobs', async () => {
    mockServer(routes);
    renderWithQuery(<MultimodalPage />);
    expect(await screen.findAllByText('No providers connected.')).toHaveLength(3);
    expect(await screen.findByText('No multimodal jobs found.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not show jobs and providers that could not be loaded as none', async () => {
    mockServer({ ...routes, 'GET /multimodal/config': down, 'GET /multimodal/jobs': down });
    renderWithQuery(<MultimodalPage />);
    expect(
      await screen.findByText('The jobs could not be loaded: Database not available')
    ).toBeInTheDocument();
    expect(
      await screen.findByText('The providers could not be loaded: Database not available')
    ).toBeInTheDocument();
    expect(screen.queryByText('No multimodal jobs found.')).not.toBeInTheDocument();
    expect(screen.queryByText('No providers connected.')).not.toBeInTheDocument();
    expect(screen.getByText('Total Jobs').nextElementSibling).toHaveTextContent('-');
  });

  it('does not call multimodal processing disabled when that is not known', async () => {
    mockServer({ ...routes, 'GET /security/policy': down });
    renderWithQuery(<MultimodalPage />);
    expect(
      await screen.findByText(/^Whether multimodal processing is enabled could not be loaded/)
    ).toBeInTheDocument();
    expect(screen.queryByText(/currently disabled/)).not.toBeInTheDocument();
  });
});
