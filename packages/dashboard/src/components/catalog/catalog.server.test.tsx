// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockServer, reply, type ServerCall } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';
import { CommunityTab } from './CommunityTab';
import { InstalledTab } from './InstalledTab';
import { MarketplaceTab } from './MarketplaceTab';
import { PersonalTab } from './PersonalTab';

/** A row as GET /marketplace answers it. */
const item = (id: string, name: string, more: object = {}) => ({
  id,
  name,
  description: `${name} does things`,
  version: '1.0.0',
  author: 'YEOMAN',
  category: 'development',
  tags: [],
  instructions: '',
  tools: [],
  installed: false,
  installedGlobally: false,
  source: 'builtin',
  origin: 'marketplace',
  downloadCount: 0,
  publishedAt: 1,
  updatedAt: 1,
  ...more,
});

const SKILL = {
  id: 's1',
  name: 'Summarize',
  description: 'Short texts',
  instructions: 'Be brief.',
  tools: [],
  triggerPatterns: [],
  enabled: true,
  source: 'user',
  status: 'active',
  usageCount: 0,
  lastUsedAt: null,
  personalityId: 'p1',
  personalityName: 'Friday',
  createdAt: 1,
  updatedAt: 1,
};

const FRIDAY = {
  id: 'p1',
  name: 'Friday',
  description: '',
  isActive: true,
  isDefault: true,
  traits: {},
};

let server: ReturnType<typeof mockServer>;

beforeEach(() => {
  server = mockServer({
    'GET /soul/personalities': { personalities: [FRIDAY] },
    'GET /marketplace/community/status': { communityRepoPath: '/repo', lastSyncedAt: null },
    'GET /marketplace': { skills: [], total: 0 },
    'GET /soul/skills': { skills: [SKILL], total: 1 },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The tabs choose the active personality as soon as it is known, and then load the list again. */
const personalityChosen = () =>
  waitFor(() => {
    expect(server.to('GET /marketplace').some((c) => c.query.get('personalityId') === 'p1')).toBe(
      true
    );
  });

describe('MarketplaceTab', () => {
  it('installs a skill for the chosen personality and reads the catalog again', async () => {
    let installed = false;
    server.routes['GET /marketplace'] = () => ({
      skills: [item('m1', 'Linter', { installed })],
      total: 1,
    });
    server.routes['POST /marketplace/m1/install'] = () => {
      installed = true;
      return { message: 'Skill installed' };
    };
    renderWithQuery(<MarketplaceTab />);
    await personalityChosen();
    await userEvent.click(await screen.findByRole('button', { name: 'Install' }));
    expect(await screen.findByRole('button', { name: 'Uninstall' })).toBeInTheDocument();
    expect(server.to('POST /marketplace/m1/install').map((c) => c.body)).toEqual([
      { personalityId: 'p1' },
    ]);
  });

  it('says why an install failed', async () => {
    server.routes['GET /marketplace'] = { skills: [item('m1', 'Linter')], total: 1 };
    server.routes['POST /marketplace/m1/install'] = reply(404, { error: 'Item not found' });
    renderWithQuery(<MarketplaceTab />);
    await personalityChosen();
    await userEvent.click(await screen.findByRole('button', { name: 'Install' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Item not found');
  });

  it('searches the whole catalog on the server', async () => {
    server.routes['GET /marketplace'] = ({ query }: ServerCall) =>
      query.get('query') === 'lint'
        ? { skills: [item('m1', 'Linter')], total: 1 }
        : { skills: [item('m2', 'Planner')], total: 1 };
    renderWithQuery(<MarketplaceTab />);
    await screen.findByText('Planner');
    await userEvent.type(screen.getByPlaceholderText('Search skills…'), 'lint');
    expect(await screen.findByText('Linter')).toBeInTheDocument();
    expect(screen.queryByText('Planner')).not.toBeInTheDocument();
    expect(server.to('GET /marketplace').at(-1)!.query.get('limit')).toBe('1000');
  });

  it('shows a failed load instead of an empty marketplace', async () => {
    server.routes['GET /marketplace'] = reply(503, { error: 'Database not available' });
    renderWithQuery(<MarketplaceTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(screen.queryByText('Marketplace is empty')).not.toBeInTheDocument();
  });
});

describe('CommunityTab', () => {
  const LOKI = item('c1', 'Loki', {
    category: 'personality:gods',
    tags: ['personality', 'community-personality', 'gods'],
    source: 'community',
    origin: 'community',
  });

  it('makes a personality of a community personality, not a skill', async () => {
    const personalities: object[] = [FRIDAY];
    server.routes['GET /soul/personalities'] = () => ({ personalities });
    server.routes['GET /marketplace'] = { skills: [LOKI], total: 1 };
    server.routes['POST /marketplace/community/personalities/install'] = () => {
      const personality = {
        ...FRIDAY,
        id: 'p2',
        name: 'Loki',
        description: '[community:gods] Loki does things',
        isActive: false,
        isDefault: false,
      };
      personalities.push(personality);
      return reply(201, { personality });
    };
    server.routes['DELETE /soul/personalities/p2'] = () => {
      personalities.pop();
      return reply(204);
    };
    renderWithQuery(<CommunityTab />);
    await userEvent.click(await screen.findByText('Personalities'));
    await userEvent.click(await screen.findByRole('button', { name: 'Install' }));

    await userEvent.click(await screen.findByRole('button', { name: 'Uninstall' }));
    expect(
      server.to('POST /marketplace/community/personalities/install').map((c) => c.body)
    ).toEqual([{ filename: 'c1' }]);
    expect(server.to('POST /marketplace/c1/install')).toEqual([]);

    // Uninstalling deletes a personality the user may have changed, so it asks.
    expect(server.to('DELETE /soul/personalities/p2')).toEqual([]);
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' })
    );
    expect(await screen.findByRole('button', { name: 'Install' })).toBeInTheDocument();
    expect(server.to('DELETE /soul/personalities/p2')).toHaveLength(1);
    expect(server.to('POST /marketplace/c1/uninstall')).toEqual([]);
  });

  it('shows a personality of the same name that the user made as not installed', async () => {
    server.routes['GET /soul/personalities'] = { personalities: [{ ...FRIDAY, name: 'Loki' }] };
    server.routes['GET /marketplace'] = { skills: [LOKI], total: 1 };
    renderWithQuery(<CommunityTab />);
    await userEvent.click(await screen.findByText('Personalities'));
    expect(await screen.findByRole('button', { name: 'Install' })).toBeInTheDocument();
  });

  it('pages through the skills by the total of the server', async () => {
    server.routes['GET /marketplace'] = ({ query }: ServerCall) => ({
      skills: [item(`c${query.get('offset')}`, `Skill ${query.get('offset')}`)],
      total: 21,
    });
    renderWithQuery(<CommunityTab />);
    await personalityChosen();
    expect(await screen.findByText('(21)')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Next →'));
    expect(await screen.findByText('Skill 20')).toBeInTheDocument();
  });

  it('says why the sync failed', async () => {
    server.routes['POST /marketplace/community/sync'] = reply(400, {
      error: 'The community repository path does not exist',
    });
    renderWithQuery(<CommunityTab />);
    await userEvent.click(await screen.findByText('Sync'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The community repository path does not exist'
    );
  });
});

describe('PersonalTab', () => {
  it('keeps the form with the reason when the server refuses a new skill', async () => {
    const message = 'instructions must be at most 8000 characters';
    server.routes['POST /soul/skills'] = reply(400, { error: message });
    renderWithQuery(<PersonalTab />);
    await screen.findByText('Summarize');
    await userEvent.click(screen.getByText('Add Skill'));
    await userEvent.type(screen.getByPlaceholderText('Skill name'), 'Long one');
    await userEvent.type(screen.getByPlaceholderText(/^Instructions/), 'A long text');
    await userEvent.click(screen.getByText('Create'));

    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getByPlaceholderText('Skill name')).toHaveValue('Long one');
    expect(screen.getByPlaceholderText(/^Instructions/)).toHaveValue('A long text');

    server.routes['POST /soul/skills'] = reply(201, { skill: { ...SKILL, id: 's2' } });
    await userEvent.click(screen.getByText('Create'));
    await waitFor(() => {
      expect(screen.queryByPlaceholderText('Skill name')).not.toBeInTheDocument();
    });
  });

  it('lists the global skills, marked, so that they can be changed and deleted', async () => {
    server.routes['GET /soul/skills'] = {
      skills: [
        { ...SKILL, id: 's2', name: 'Everywhere', personalityId: null, personalityName: undefined },
        { ...SKILL, id: 's3', name: 'Elsewhere', personalityId: 'p9' },
      ],
      total: 2,
    };
    server.routes['DELETE /soul/skills/s2'] = reply(204);
    renderWithQuery(<PersonalTab />);
    const card = (await screen.findByText('Everywhere')).closest<HTMLElement>('.card')!;
    expect(within(card).getByText('Global')).toBeInTheDocument();
    expect(screen.queryByText('Elsewhere')).not.toBeInTheDocument();
    await userEvent.click(within(card).getByTitle('Delete'));
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' })
    );
    await waitFor(() => {
      expect(server.to('DELETE /soul/skills/s2')).toHaveLength(1);
    });
  });

  /** Picks a file with these fields as an exported skill. */
  const importSkill = (fields: object) =>
    userEvent.upload(
      document.querySelector<HTMLInputElement>('input[type="file"]')!,
      new File([JSON.stringify({ $schema: 'sy-skill/1', ...fields })], 'a.skill.json', {
        type: 'application/json',
      })
    );

  it('imports a skill beside an open form without touching the form', async () => {
    server.routes['POST /soul/skills'] = reply(201, { skill: { ...SKILL, id: 's2' } });
    renderWithQuery(<PersonalTab />);
    await screen.findByText('Summarize');
    await userEvent.click(screen.getByText('Add Skill'));
    await userEvent.type(screen.getByPlaceholderText('Skill name'), 'Half done');
    await importSkill({ name: 'Imported', instructions: 'Do it.', personalityId: 'p1' });
    expect(await screen.findByText('"Imported" imported successfully.')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Skill name')).toHaveValue('Half done');

    const message = 'instructions must be at most 8000 characters';
    server.routes['POST /soul/skills'] = reply(400, { error: message });
    await importSkill({ name: 'Too long', instructions: 'x' });
    // Beside the import, not as the failure of the form
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('gives an imported skill of an unknown personality to the one that is shown', async () => {
    server.routes['POST /soul/skills'] = reply(201, { skill: { ...SKILL, id: 's2' } });
    renderWithQuery(<PersonalTab />);
    await screen.findByText('Summarize');
    await importSkill({ name: 'Foreign', instructions: 'Do it.', personalityId: 'elsewhere' });
    await importSkill({ name: 'For all', instructions: 'Do it.', personalityId: null });
    await waitFor(() => {
      expect(server.to('POST /soul/skills').map((c) => c.body)).toEqual([
        { name: 'Foreign', instructions: 'Do it.', personalityId: 'p1', source: 'user' },
        { name: 'For all', instructions: 'Do it.', personalityId: null, source: 'user' },
      ]);
    });
  });

  it('shows the failure of the latest change, not of an earlier one', async () => {
    server.routes['DELETE /soul/skills/s1'] = reply(403, { error: 'You may not delete' });
    server.routes['POST /soul/skills/s1/disable'] = reply(403, { error: 'You may not disable' });
    renderWithQuery(<PersonalTab />);
    await userEvent.click(await screen.findByTitle('Delete'));
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' })
    );
    expect(await screen.findByText('You may not delete')).toBeInTheDocument();
    await userEvent.click(screen.getByTitle('Disable'));
    expect(await screen.findByText('You may not disable')).toBeInTheDocument();
    expect(screen.queryByText('You may not delete')).not.toBeInTheDocument();
  });

  it('does not offer to move a skill, which the server does not do', async () => {
    renderWithQuery(<PersonalTab />);
    const card = (await screen.findByText('Summarize')).closest<HTMLElement>('.card')!;
    await userEvent.click(within(card).getByTitle('Edit'));
    expect(screen.getByLabelText('Personality')).toBeDisabled();
    expect(screen.getByLabelText('Personality')).toHaveValue('p1');
    await userEvent.click(screen.getByText('Add Skill'));
    expect(screen.getByLabelText('Personality')).toBeEnabled();
  });
});

describe('InstalledTab', () => {
  it('uninstalls a marketplace personality from everybody who has it', async () => {
    const instructions = '---\nname: Security Expert\n---\nBe careful.';
    let skills = ['s1', 's2'].map((id) => ({
      ...SKILL,
      id,
      name: 'Security Expert',
      source: 'marketplace',
      personalityId: id,
      instructions,
    }));
    server.routes['GET /soul/skills'] = () => ({ skills, total: skills.length });
    server.routes['GET /marketplace'] = {
      skills: [item('m1', 'Security Expert', { category: 'personality', installed: true })],
      total: 1,
    };
    for (const id of ['s1', 's2']) {
      server.routes[`DELETE /soul/skills/${id}`] = () => {
        // As the server does: 404 for a skill that is gone already
        const known = skills.some((s) => s.id === id);
        skills = skills.filter((s) => s.id !== id);
        return known ? reply(204) : reply(404, { error: `Skill not found: ${id}` });
      };
    }
    // This would delete the skills too, and make the requests above fail
    server.routes['POST /marketplace/m1/uninstall'] = () => {
      skills = [];
      return { message: 'Skill uninstalled' };
    };
    renderWithQuery(<InstalledTab />);
    await userEvent.click(await screen.findByRole('button', { name: 'Personalities' }));
    await userEvent.click(await screen.findByTitle('Uninstall'));
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Uninstall' })
    );
    expect(await screen.findByText(/No personalities installed/)).toBeInTheDocument();
    expect(server.calls.filter((c) => c.method !== 'GET').map((c) => c.path)).toEqual([
      '/soul/skills/s1',
      '/soul/skills/s2',
    ]);
  });

  it('shows a failed load of workflows and swarms instead of "none installed"', async () => {
    server.routes['GET /workflows'] = reply(503, { error: 'Workflows are out' });
    server.routes['GET /agents/swarms/templates'] = reply(503, { error: 'Swarms are out' });
    renderWithQuery(<InstalledTab workflowsEnabled subAgentsEnabled />);
    await userEvent.click(await screen.findByRole('button', { name: 'Workflows' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Workflows are out');
    await userEvent.click(screen.getByRole('button', { name: 'Swarm Templates' }));
    expect(await screen.findByText('Swarms are out')).toBeInTheDocument();
    expect(screen.queryByText(/installed yet/)).not.toBeInTheDocument();
  });
});
