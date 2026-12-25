// @vitest-environment jsdom
/** The default model against the answers of sy-core (routes/models.rs). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ModelManagement } from './ModelManagement';
import { mockServer, reply } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';

const info = {
  current: null,
  available: {
    openai: [{ provider: 'openai', model: 'gpt-4o', inputPer1M: null, outputPer1M: null }],
  },
};

describe('Default model', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('says why it was not set, and keeps the choice', async () => {
    const server = mockServer({
      'GET /model/default': { provider: null, model: null },
      'GET /model/info': info,
      'POST /model/default': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<ModelManagement />);
    await screen.findByRole('option', { name: 'gpt-4o' });
    await userEvent.selectOptions(screen.getByRole('combobox'), 'openai::gpt-4o');
    await userEvent.click(screen.getByRole('button', { name: 'Set Default' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The default model was not set: Database not available'
    );
    expect(screen.getByRole('combobox')).toHaveValue('openai::gpt-4o');
    expect(server.to('POST /model/default')[0].body).toEqual({
      provider: 'openai',
      model: 'gpt-4o',
    });
  });

  it('is unknown when it could not be loaded', async () => {
    mockServer({
      'GET /model/default': reply(503, { error: 'Database not available' }),
      'GET /model/info': info,
    });
    renderWithQuery(<ModelManagement />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not load the default model: Database not available'
    );
    expect(screen.getByText('Unknown')).toBeInTheDocument();
    expect(screen.queryByText('Using config file')).not.toBeInTheDocument();
  });
});
