// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockServer, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';
import { NewEntityDialog } from './NewEntityDialog';

let server: ReturnType<typeof mockServer>;
const onClose = vi.fn();

beforeEach(() => {
  onClose.mockClear();
  server = mockServer({
    'GET /model/info': { current: null, available: {} },
    'GET /soul/personalities': { personalities: [{ id: 'p1', name: 'Friday' }] },
  });
  // The dialog leaves the page by assigning location.href, which jsdom does not do.
  vi.stubGlobal('location', { href: '/', origin: 'http://localhost' });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function open(entity: string) {
  renderWithQuery(<NewEntityDialog open onClose={onClose} />);
  await userEvent.click(screen.getByText(entity));
}

const type = (placeholder: string, text: string) =>
  userEvent.type(screen.getByPlaceholderText(placeholder), text);
const create = () => userEvent.click(screen.getByRole('button', { name: 'Create' }));
const closed = () =>
  waitFor(() => {
    expect(onClose).toHaveBeenCalledTimes(1);
  });

describe('the New dialog', () => {
  it('creates a skill with everything that was typed', async () => {
    server.routes['POST /soul/skills'] = reply(201, { skill: { id: 's1' } });
    await open('Skill');
    await type('e.g., Git Helper', 'MySkill');
    await type('What this skill does', 'Does things');
    await type('e.g., /git or on_push', '/test');
    await type('What the skill does...', 'Run the tests.');
    await screen.findByRole('option', { name: 'Friday' });
    await userEvent.selectOptions(screen.getByLabelText('Personality'), 'p1');
    await create();
    await closed();
    expect(server.to('POST /soul/skills').map((c) => c.body)).toEqual([
      {
        name: 'MySkill',
        description: 'Does things',
        instructions: 'Run the tests.',
        triggerPatterns: ['/test'],
        enabled: true,
        source: 'user',
        personalityId: 'p1',
      },
    ]);
  });

  it('keeps the text and says why when the server refuses a skill', async () => {
    server.routes['POST /soul/skills'] = reply(400, { error: 'name is already used' });
    await open('Skill');
    await type('e.g., Git Helper', 'MySkill');
    await type('What the skill does...', 'Run the tests.');
    await create();
    expect(await screen.findByRole('alert')).toHaveTextContent('name is already used');
    expect(screen.getByPlaceholderText('e.g., Git Helper')).toHaveValue('MySkill');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('creates a sub-agent profile', async () => {
    server.routes['POST /agents/profiles'] = reply(201, { profile: { id: 'a1' } });
    await open('Sub-Agent');
    await type('e.g., Research Agent', 'Research');
    await type('You are a...', 'You research.');
    await create();
    await closed();
    expect(server.to('POST /agents/profiles').map((c) => c.body)).toEqual([
      { name: 'Research', description: '', systemPrompt: 'You research.' },
    ]);
  });

  it('creates an experiment with two variants', async () => {
    server.routes['POST /experiments'] = reply(201, { experiment: { id: 'e1' } });
    await open('Experiment');
    await type('e.g., New Voice UI', 'Test Exp');
    await create();
    await closed();
    expect(server.to('POST /experiments').map((c) => c.body)).toEqual([
      {
        name: 'Test Exp',
        description: '',
        variants: [
          { name: 'Control', config: {}, trafficPercent: 50 },
          { name: 'Variant A', config: {}, trafficPercent: 50 },
        ],
      },
    ]);
  });

  it('creates a role and opens the role settings', async () => {
    server.routes['POST /auth/roles'] = reply(201, { id: 'r1', name: 'Reviewer' });
    await open('Custom Role');
    await type('e.g., Data Analyst', 'Reviewer');
    await create();
    await closed();
    expect(server.to('POST /auth/roles').map((c) => c.body)).toEqual([
      { name: 'Reviewer', description: '', permissions: [] },
    ]);
    expect(window.location.href).toBe('/roles');
  });

  it('says why the server refused a role', async () => {
    const message = 'Cannot create a role with a reserved built-in name';
    server.routes['POST /auth/roles'] = reply(403, { error: message });
    await open('Custom Role');
    await type('e.g., Data Analyst', 'admin');
    await create();
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(window.location.href).toBe('/');
  });

  it('hands the model of a personality over with its provider', async () => {
    server.routes['GET /model/info'] = {
      current: null,
      available: { anthropic: [{ model: 'claude-sonnet-4-6' }] },
    };
    await open('Personality');
    await type('e.g., Coding Assistant', 'Bot');
    await screen.findByRole('option', { name: 'claude-sonnet-4-6' });
    await userEvent.selectOptions(screen.getByLabelText('Model'), 'claude-sonnet-4-6');
    await create();
    const url = new URL(window.location.href, 'http://localhost');
    expect(url.pathname).toBe('/personality/new');
    expect(url.searchParams.get('model')).toBe('anthropic:claude-sonnet-4-6');
  });
});
