// @vitest-environment jsdom
/** Provider keys against the answers of crates/sy-core/src/routes/admin_settings.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ProviderKeysSettings } from './ProviderKeysSettings';
import { mockServer, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ProviderKeysSettings', () => {
  it('does not say that no key is configured when that is not known', async () => {
    mockServer({ 'GET /secrets': reply(403, { error: 'Forbidden' }) });
    renderWithQuery(<ProviderKeysSettings />);
    expect(
      await screen.findByText('Could not load which keys are configured: Forbidden')
    ).toBeInTheDocument();
    expect(screen.queryByText(/providers configured/)).not.toBeInTheDocument();
  });

  it('does not take the empty list of a server without its database for no keys', async () => {
    mockServer({
      'GET /secrets': { keys: [] },
      // The fields of routes/health.rs
      'GET /health': {
        status: 'degraded',
        version: '0.5.5',
        uptime: 60_000,
        uptimeSeconds: 60,
        environment: 'production',
        networkMode: 'local',
        checks: { database: false, auditChain: false },
      },
    });
    renderWithQuery(<ProviderKeysSettings />);
    expect(
      await screen.findByText('Could not load which keys are configured: Database not available')
    ).toBeInTheDocument();
    expect(screen.queryByText(/providers configured/)).not.toBeInTheDocument();
  });

  it('keeps a key that was not saved, and says why', async () => {
    mockServer({
      'GET /secrets': { keys: [] },
      'PUT /secrets/OPENAI_API_KEY': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<ProviderKeysSettings />);
    await screen.findByText('0 of 7 providers configured');
    await userEvent.selectOptions(screen.getByRole('combobox'), 'openai');
    await userEvent.type(screen.getByPlaceholderText('sk-...'), 'sk-12345678');
    await userEvent.click(screen.getByRole('button', { name: 'Save Key' }));
    expect(
      await screen.findByText('The key was not saved: Database not available')
    ).toBeInTheDocument();
    expect(screen.getByPlaceholderText('sk-...')).toHaveValue('sk-12345678');
  });

  it('says why a key was not deleted', async () => {
    mockServer({
      'GET /secrets': { keys: ['OPENAI_API_KEY'] },
      'DELETE /secrets/OPENAI_API_KEY': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<ProviderKeysSettings />);
    await screen.findByText('1 of 7 providers configured');
    await userEvent.selectOptions(screen.getByRole('combobox'), 'openai');
    await userEvent.click(screen.getByRole('button', { name: 'Delete OpenAI key' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(
      await screen.findByText('The key was not deleted: Database not available')
    ).toBeInTheDocument();
  });
});
