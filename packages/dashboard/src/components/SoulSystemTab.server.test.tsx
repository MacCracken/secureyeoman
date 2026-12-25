// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockServer, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';
import { SoulSystemTab } from './SoulSystemTab';

/** A row as GET /soul/strategies answers it. */
const strategy = (id: string, name: string, isBuiltin: boolean) => ({
  id,
  name,
  slug: id,
  description: '',
  promptPrefix: 'Think.',
  category: 'chain_of_thought',
  isBuiltin,
  createdAt: 1,
  updatedAt: 1,
});

const BUILTIN = strategy('cot', 'Step by step', true);
const OWN = strategy('own', 'My way', false);

let server: ReturnType<typeof mockServer>;

beforeEach(() => {
  server = mockServer({
    'GET /soul/config': {
      config: { enabled: true, learningMode: [], maxSkills: 10, maxPromptTokens: 16000 },
    },
    'GET /soul/personalities': { personalities: [] },
    'GET /soul/strategies': { items: [BUILTIN, OWN], total: 2 },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('reasoning strategies', () => {
  it('lists them with their category; only the own ones can be deleted', async () => {
    server.routes['DELETE /soul/strategies/own'] = () => {
      server.routes['GET /soul/strategies'] = { items: [BUILTIN], total: 1 };
      return reply(204);
    };
    renderWithQuery(<SoulSystemTab />);
    await screen.findByText('Step by step');
    expect(screen.getAllByText('chain of thought')).toHaveLength(2);
    await userEvent.click(screen.getByTitle('Delete strategy'));
    await waitFor(() => {
      expect(screen.queryByText('My way')).not.toBeInTheDocument();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('creates one, and keeps the form when the slug is taken', async () => {
    server.routes['POST /soul/strategies'] = reply(409, {
      error: 'A strategy with this slug already exists',
    });
    renderWithQuery(<SoulSystemTab />);
    await screen.findByText('Step by step');
    await userEvent.click(screen.getByRole('button', { name: 'New' }));
    await userEvent.type(screen.getByPlaceholderText('Name'), 'Mine');
    await userEvent.type(screen.getByPlaceholderText('slug-like-this'), 'own');
    await userEvent.type(screen.getByPlaceholderText('Prompt prefix...'), 'Think twice.');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'A strategy with this slug already exists'
    );
    expect(screen.getByPlaceholderText('Name')).toHaveValue('Mine');
    expect(server.to('POST /soul/strategies')[0].body).toEqual({
      name: 'Mine',
      slug: 'own',
      category: 'chain_of_thought',
      description: '',
      promptPrefix: 'Think twice.',
    });
  });

  it('says why one could not be deleted', async () => {
    server.routes['DELETE /soul/strategies/own'] = reply(403, { error: 'Not allowed' });
    renderWithQuery(<SoulSystemTab />);
    await userEvent.click(await screen.findByTitle('Delete strategy'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not allowed');
    expect(screen.getByText('My way')).toBeInTheDocument();
  });

  it('shows a failed load instead of an empty list', async () => {
    server.routes['GET /soul/strategies'] = reply(503, { error: 'Database not available' });
    renderWithQuery(<SoulSystemTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(screen.queryByText('No strategies found.')).not.toBeInTheDocument();
  });
});
