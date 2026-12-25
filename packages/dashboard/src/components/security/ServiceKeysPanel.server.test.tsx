// @vitest-environment jsdom
/** The service keys against the answers of sy-core (routes/admin_settings.rs). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ServiceKeysPanel } from './ServiceKeysPanel';
import { mockServer, reply } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';

describe('Service keys', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('says why a key was not saved, and keeps what was typed', async () => {
    mockServer({
      'GET /secrets': { keys: [] },
      'PUT /secrets/GIT_TOKEN': reply(400, {
        error: 'This variable cannot be set as a secret; configure it in the environment',
        name: 'GIT_TOKEN',
      }),
    });
    renderWithQuery(<ServiceKeysPanel />);
    await userEvent.click(screen.getByTestId('category-Custom Secrets'));
    await userEvent.click(screen.getByRole('button', { name: 'Add Custom Secret' }));
    const name = screen.getByPlaceholderText('MY_SECRET_KEY');
    await userEvent.type(name, 'GIT_TOKEN');
    await userEvent.type(screen.getByPlaceholderText('••••••••'), 's3cret');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The key was not saved: This variable cannot be set as a secret'
    );
    expect(name).toHaveValue('GIT_TOKEN');
  });

  it('says why a key was not removed', async () => {
    mockServer({
      'GET /secrets': { keys: ['SHODAN_API_KEY'] },
      'DELETE /secrets/SHODAN_API_KEY': reply(500, { error: 'Internal server error' }),
    });
    renderWithQuery(<ServiceKeysPanel />);
    await userEvent.click(screen.getByTestId('category-Security'));
    await userEvent.click(await screen.findByRole('button', { name: 'Remove SHODAN_API_KEY' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The key was not removed: Internal server error'
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('counts no keys that it could not load', async () => {
    mockServer({ 'GET /secrets': reply(403, { error: 'Admin role required' }) });
    renderWithQuery(<ServiceKeysPanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Admin role required');
    expect(screen.queryByText(/service keys configured/)).not.toBeInTheDocument();
  });
});
