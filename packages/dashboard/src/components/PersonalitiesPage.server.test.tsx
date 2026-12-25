// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { mockServer, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';
import { PersonalityEditor, PersonalityEditPage, PersonalityView } from './PersonalitiesPage';

vi.mock('../hooks/useCollabEditor.js', () => ({
  useCollabEditor: (_doc: string | null, _field: string, initial = '') => ({
    text: initial,
    onTextChange: () => {},
    presenceUsers: [],
  }),
}));

/** A row as GET /soul/personalities answers it. */
const ROW = {
  id: 'p1',
  name: 'Friday',
  description: 'Runs the house',
  systemPrompt: 'Be kind.',
  traits: { humor: 'subtle' },
  sex: 'unspecified',
  voice: '',
  preferredLanguage: '',
  defaultModel: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
  includeArchetypes: true,
  isActive: false,
  body: {
    enabled: false,
    reasoningConfig: { enabled: true, effort: 'high' },
    costBudget: { dailyUsd: 5 },
    maxPromptTokens: 9000,
    strictSystemPromptConfidentiality: true,
    notebookTokenBudget: 4000,
    enableCitations: true,
    // The form has no switch for this one
    mcpFeatures: { exposePdf: true, exposeWeb: true },
  },
  createdAt: 1,
  updatedAt: 1,
  modelFallbacks: [{ provider: 'openai', model: 'gpt-4o' }],
  isDefault: false,
  injectDateTime: false,
  empathyResonance: false,
  avatarUrl: null,
  tenantId: 'default',
  voiceProfileId: null,
  brainConfig: {},
};

let server: ReturnType<typeof mockServer>;

beforeEach(() => {
  server = mockServer({
    'GET /soul/personalities': { personalities: [ROW] },
    'GET /soul/skills': { skills: [] },
    'GET /brain/knowledge': { knowledge: [] },
    'GET /brain/heartbeat/tasks': { tasks: [] },
    'GET /spirit/passions': { passions: [] },
    'GET /spirit/inspirations': { inspirations: [] },
    'GET /spirit/pains': { pains: [] },
    'GET /model/info': {
      available: { anthropic: [{ model: 'claude-sonnet-4-6' }], openai: [{ model: 'gpt-4o' }] },
    },
    'POST /soul/personalities': reply(201, { personality: ROW }),
    'PUT /soul/personalities/p1': { personality: ROW },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderPage(page = <PersonalityEditor />) {
  renderWithQuery(page);
  return userEvent.setup();
}

const field = (label: string) =>
  screen.getByText(label).parentElement!.querySelector('input, select, textarea')!;

async function openEditor() {
  const user = renderPage();
  await user.click(await screen.findByLabelText('Edit personality Friday'));
  return user;
}

describe('saving a personality', () => {
  it('sends every field of a new personality', async () => {
    const user = renderPage();
    await user.click(await screen.findByText('New Personality'));
    await user.type(field('Identity'), 'Jarvis');
    await user.selectOptions(field('Physiognomy (Gender)'), 'male');
    // Its switch has no label of its own, so it is found by the text beside it.
    await user.click(
      screen.getByText('Ontostasis').parentElement!.nextElementSibling!.querySelector('input')!
    );
    await user.click(screen.getByText('Brain - Intellect'));
    await user.selectOptions(
      field('Default Model'),
      await screen.findAllByText('gpt-4o').then((options) => options[0])
    );
    await user.click(screen.getByText('Body - Endowments'));
    await user.type(field('Voice'), 'warm');
    await user.type(field('Preferred Language'), 'English');
    await user.click(screen.getByText('Save'));

    await waitFor(() => {
      expect(server.to('POST /soul/personalities')).toHaveLength(1);
    });
    expect(server.to('POST /soul/personalities')[0].body).toMatchObject({
      name: 'Jarvis',
      sex: 'male',
      voice: 'warm',
      preferredLanguage: 'English',
      voiceProfileId: null,
      defaultModel: { provider: 'openai', model: 'gpt-4o' },
      modelFallbacks: [],
      body: { resourcePolicy: { deletionMode: 'manual' } },
      brainConfig: { proactiveConfig: { enabled: false } },
    });
  });

  it('takes over what was typed in the New dialog', async () => {
    const query = new URLSearchParams({
      create: 'true',
      name: 'Jarvis',
      description: 'A butler',
      model: 'openai:gpt-4o',
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={[`/personality/new?${query}`]}>
          <Routes>
            <Route path="/personality/new" element={<PersonalityEditPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );
    await userEvent.click(await screen.findByText('Save'));
    await waitFor(() => {
      expect(server.to('POST /soul/personalities')).toHaveLength(1);
    });
    expect(server.to('POST /soul/personalities')[0].body).toMatchObject({
      name: 'Jarvis',
      description: 'A butler',
      defaultModel: { provider: 'openai', model: 'gpt-4o' },
    });
  });

  it('stays, on the new personality, when it cannot be made the default', async () => {
    server.routes['POST /soul/personalities'] = reply(201, { personality: { ...ROW, id: 'p2' } });
    server.routes['POST /soul/personalities/p2/set-default'] = reply(500, { error: 'Not now' });
    server.routes['PUT /soul/personalities/p2'] = { personality: { ...ROW, id: 'p2' } };
    const user = renderPage(<PersonalityEditor initialEditingId="new" />);
    await user.type(field('Identity'), 'Friday II');
    await user.click(screen.getByLabelText('Default personality'));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findAllByText('Not now')).length).toBeGreaterThan(0);
    expect(field('Identity')).toHaveValue('Friday II');
    // Another try saves the one that exists, instead of making a second one
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(server.to('PUT /soul/personalities/p2')).toHaveLength(1);
    });
    expect(server.to('POST /soul/personalities')).toHaveLength(1);
  });

  it('sends changed fields, and null for "Use system default"', async () => {
    const user = await openEditor();
    await user.click(screen.getByText('Spirit - Pathos'));
    await user.click(
      screen.getByText('Empathy Resonance').closest('div.items-center')!.querySelector('input')!
    );
    await user.click(screen.getByText('Brain - Intellect'));
    await screen.findAllByText('gpt-4o');
    await user.selectOptions(field('Default Model'), '');
    await user.click(screen.getByLabelText('Remove fallback'));
    await user.click(screen.getByText('Save'));

    await waitFor(() => {
      expect(server.to('PUT /soul/personalities/p1')).toHaveLength(1);
    });
    expect(server.to('PUT /soul/personalities/p1')[0].body).toMatchObject({
      empathyResonance: true,
      defaultModel: null,
      modelFallbacks: [],
    });
  });

  it('takes a setting that was turned off out of the body', async () => {
    const user = await openEditor();
    await user.click(screen.getByText('Brain - Intellect'));
    await user.click(screen.getByLabelText('System Prompt Confidentiality'));
    await user.click(screen.getByText('Cost Budget'));
    await user.clear(screen.getByDisplayValue('5'));
    await user.click(screen.getByText('Save'));

    await waitFor(() => {
      expect(server.to('PUT /soul/personalities/p1')).toHaveLength(1);
    });
    const { body } = server.to('PUT /soul/personalities/p1')[0].body as { body: object };
    expect(body).not.toHaveProperty('strictSystemPromptConfidentiality');
    expect(body).not.toHaveProperty('costBudget');
    expect(body).toMatchObject({
      reasoningConfig: { enabled: true, effort: 'high' },
      maxPromptTokens: 9000,
      notebookTokenBudget: 4000,
      enableCitations: true,
      mcpFeatures: { exposePdf: true, exposeWeb: true, exposeGit: false },
    });
  });

  it('keeps what was set over the API and has no field here', async () => {
    const stored = {
      ...ROW,
      body: {
        ...ROW.body,
        heartEnabled: false,
        resourcePolicy: {
          deletionMode: 'manual',
          rateLimitConfig: { chatRequestsPerMinute: 5, enabled: true },
        },
        // A family without a switch, one with, and two that the MCP service offers nobody
        mcpFeatures: {
          exposePdf: true,
          exposeCicd: true,
          exposeTwingate: true,
          exposeTerminal: true,
        },
        creationConfig: { skills: true, allowSkillCreation: true },
      },
      brainConfig: { proactiveConfig: { enabled: true }, recall: { depth: 3 } },
    };
    server.routes['GET /soul/personalities'] = { personalities: [stored] };
    const user = await openEditor();
    await user.click(screen.getByText('Save'));
    await waitFor(() => {
      expect(server.to('PUT /soul/personalities/p1')).toHaveLength(1);
    });
    expect(server.to('PUT /soul/personalities/p1')[0].body).toMatchObject({
      body: {
        heartEnabled: false,
        resourcePolicy: stored.body.resourcePolicy,
        mcpFeatures: stored.body.mcpFeatures,
        creationConfig: { skills: true, tasks: false, allowSkillCreation: true },
      },
      brainConfig: { proactiveConfig: { enabled: true }, recall: { depth: 3 } },
    });
  });

  it('keeps the form open with the reason when the server refuses it', async () => {
    server.routes['PUT /soul/personalities/p1'] = reply(400, {
      error: 'description must be at most 1000 characters',
    });
    const user = await openEditor();
    await user.type(field('Identity'), ' II');
    await user.click(screen.getByText('Save'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'description must be at most 1000 characters'
    );
    expect(field('Identity')).toHaveValue('Friday II');
  });
});

describe('the list of personalities', () => {
  it('shows a failed load instead of "No personalities yet"', async () => {
    server.routes['GET /soul/personalities'] = reply(503, { error: 'Database not available' });
    renderPage(<PersonalityView />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
    expect(screen.queryByText('No personalities yet')).not.toBeInTheDocument();
  });

  it('shows why a personality was not deleted', async () => {
    server.routes['DELETE /soul/personalities/p1'] = reply(400, {
      error: 'Cannot delete the active personality',
    });
    const user = renderPage(<PersonalityView />);
    await user.click(await screen.findByTitle('Delete Friday'));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Cannot delete the active personality'
    );
  });

  it('says that a personality is gone instead of showing an empty page', async () => {
    renderPage(<PersonalityEditor initialEditingId="p9" />);
    expect(await screen.findByText('This personality does not exist.')).toBeInTheDocument();
  });

  it('forgets a failure once a later change went well', async () => {
    server.routes['DELETE /soul/personalities/p1'] = reply(400, { error: 'It is in use' });
    server.routes['POST /soul/personalities/p1/set-default'] = { personality: ROW };
    const user = renderPage(<PersonalityView />);
    await user.click(await screen.findByTitle('Delete Friday'));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('It is in use');
    await user.click(screen.getByTitle('Set Friday as default'));
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('exports a personality to a file that can be imported again', async () => {
    let exported: Blob | undefined;
    // jsdom has neither.
    Object.assign(URL, {
      createObjectURL: (blob: Blob) => ((exported = blob), 'blob:x'),
      revokeObjectURL: () => {},
    });
    const user = renderPage(<PersonalityView />);
    await user.click(await screen.findByTitle('Export Friday'));
    await user.upload(
      screen.getByLabelText('Import personality'),
      new File([exported!], 'Friday.json', { type: 'application/json' })
    );
    await waitFor(() => {
      expect(server.to('POST /soul/personalities')).toHaveLength(1);
    });
    const sent = server.to('POST /soul/personalities')[0].body;
    expect(sent).toMatchObject({ name: 'Friday', systemPrompt: 'Be kind.', body: ROW.body });
    expect(sent).not.toHaveProperty('id');
  });

  it('says why a file cannot be imported', async () => {
    const user = renderPage(<PersonalityView />);
    await screen.findByText('Friday');
    await user.upload(
      screen.getByLabelText('Import personality'),
      new File(['# Friday'], 'friday.json', { type: 'application/json' })
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'friday.json is not a personality export'
    );
    expect(server.to('POST /soul/personalities')).toEqual([]);
  });
});

describe('the MCP tools of a personality', () => {
  const openTools = async () => {
    const user = await openEditor();
    await user.click(screen.getByText('Body - Endowments'));
    await user.click(screen.getByText('MCP Connections'));
    return user;
  };

  beforeEach(() => {
    server.routes['GET /soul/personalities'] = {
      personalities: [{ ...ROW, body: { ...ROW.body, enabled: true, selectedServers: ['m1'] } }],
    };
    server.routes['GET /mcp/servers'] = {
      servers: [{ id: 'm1', name: 'YEOMAN MCP', description: '', enabled: true }],
      total: 1,
    };
    server.routes['GET /mcp/config'] = {
      exposeJenkins: true,
      exposeBullshiftTools: true,
      exposePhotisnadiTools: false,
    };
  });

  it('have a switch for each family that the operator has switched on', async () => {
    const user = await openTools();
    await user.click(await screen.findByRole('checkbox', { name: 'CI/CD Platforms' }));
    await user.click(screen.getByRole('checkbox', { name: /^BullShift/ }));
    const photisnadi = screen.getByRole('checkbox', { name: /^Photisnadi/ });
    expect(photisnadi).toBeDisabled();
    expect(photisnadi).toHaveAccessibleName(/enable Photisnadi in Connections > MCP first/);
    await user.click(screen.getByText('Save'));
    await waitFor(() => {
      expect(server.to('PUT /soul/personalities/p1')).toHaveLength(1);
    });
    expect(server.to('PUT /soul/personalities/p1')[0].body).toMatchObject({
      body: { mcpFeatures: { exposeCicd: true, exposeBullshift: true, exposePhotisnadi: false } },
    });
  });

  it('have no switch for families that the MCP service offers nobody', async () => {
    server.routes['GET /mcp/config'] = {
      exposeDesktopControl: true,
      exposeTerminal: true,
      exposeTwingateTools: true,
      exposeOrgIntentTools: true,
    };
    server.routes['GET /security/policy'] = { allowOrgIntent: true, allowIntentEditor: true };
    const user = await openTools();
    await user.click(screen.getByText('Brain - Intellect'));
    await screen.findByRole('checkbox', { name: /^Browser Automation/ });
    expect(screen.queryByText(/Terminal|Twingate|Remote Desktop/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Organizational Intent/)).not.toBeInTheDocument();
  });

  it('name the place where Network Tools are switched on', async () => {
    await openTools();
    expect(await screen.findByRole('checkbox', { name: /^NVD/ })).toHaveAccessibleName(
      /enable Network Tools in Connections first/
    );
  });

  it('are not said to be missing when the servers cannot be loaded', async () => {
    server.routes['GET /mcp/servers'] = reply(503, { error: 'Database not available' });
    await openTools();
    expect(await screen.findByText('Database not available')).toBeInTheDocument();
    expect(screen.queryByText(/No MCP servers configured/)).not.toBeInTheDocument();
  });
});

describe('the sections of the editor', () => {
  it.each([
    ['GET /integrations', 'Integrations are out'],
    ['GET /auth/oauth/tokens', 'Accounts are out'],
  ])('do not say that there are no integrations when %s failed', async (route, error) => {
    server.routes['GET /integrations'] = { integrations: [], total: 0, running: 0 };
    server.routes['GET /auth/oauth/tokens'] = { tokens: [] };
    server.routes[route] = reply(503, { error });
    const user = await openEditor();
    await user.click(screen.getByText('Body - Endowments'));
    await user.click(screen.getByText('Integration Access'));
    expect(await screen.findByText(error)).toBeInTheDocument();
    expect(screen.queryByText(/No integrations configured/)).not.toBeInTheDocument();
  });

  it('say why capabilities are locked when the security policy could not be loaded', async () => {
    server.routes['GET /security/policy'] = reply(503, { error: 'Database not available' });
    const user = await openEditor();
    await user.click(screen.getByText('Body - Endowments'));
    expect(
      await screen.findByText('Could not load the security policy: Database not available')
    ).toBeInTheDocument();
  });

  it.each([
    ['passions', 'Name', 'Chess', { name: 'Chess', description: '', intensity: 0.5 }],
    ['inspirations', 'Source', 'Ada', { source: 'Ada', description: '', impact: 0.5 }],
    ['pains', 'Trigger', 'Noise', { trigger: 'Noise', description: '', severity: 0.5 }],
  ])('keeps what was typed and says why when %s are refused', async (list, box, text, body) => {
    server.routes[`POST /spirit/${list}`] = reply(400, { error: 'Maximum limit reached (20)' });
    const user = await openEditor();
    await user.click(screen.getByText('Spirit - Pathos'));
    const input = screen.getByPlaceholderText(box);
    await user.type(input, text);
    await user.click(
      within(input.parentElement!.parentElement!).getByRole('button', { name: 'Add' })
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Maximum limit reached (20)');
    expect(input).toHaveValue(text);
    expect(server.to(`POST /spirit/${list}`).map((c) => c.body)).toEqual([body]);
  });

  it('shows the heartbeat tasks without controls the server has no route for', async () => {
    server.routes['GET /brain/heartbeat/tasks'] = {
      tasks: [
        {
          name: 'mood_decay',
          type: 'mood',
          enabled: true,
          intervalMs: 30000,
          lastRunAt: null,
          config: {},
        },
      ],
    };
    const user = await openEditor();
    await user.click(screen.getByText('Heart — Pulse'));
    const task = (await screen.findByText('mood_decay')).parentElement!;
    expect(task).toHaveTextContent('last: never');
    expect(within(task).queryByRole('checkbox')).toBeNull();
    expect(within(task).queryByRole('button')).toBeNull();
  });

  it('offers no version history, prompt preview or external sync', async () => {
    const user = await openEditor();
    await user.click(screen.getByText('Brain - Intellect'));
    expect(screen.queryByText('Version History')).toBeNull();
    expect(screen.queryByText('Preview Prompt')).toBeNull();
    expect(screen.queryByText('External Brain Sync')).toBeNull();
    expect(screen.queryByLabelText('Organizational Knowledge Base')).toBeNull();
  });

  it('stores a picture in the personality', async () => {
    const user = await openEditor();
    await user.upload(
      screen.getByText('Upload Photo').querySelector('input')!,
      new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' })
    );
    await waitFor(() => {
      expect(server.to('PUT /soul/personalities/p1').map((c) => c.body)).toEqual([
        { avatarUrl: 'data:image/svg+xml;base64,PHN2Zy8+' },
      ]);
    });
  });

  it('shows a stored picture as it is', async () => {
    const avatarUrl = 'data:image/svg+xml;base64,PHN2Zy8+';
    server.routes['GET /soul/personalities'] = { personalities: [{ ...ROW, avatarUrl }] };
    renderPage(<PersonalityView />);
    expect(await screen.findByAltText('Friday')).toHaveAttribute('src', avatarUrl);
  });
});
