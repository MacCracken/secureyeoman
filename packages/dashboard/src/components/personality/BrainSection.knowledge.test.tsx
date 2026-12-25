// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrainSection } from './BrainSection';

const entry = {
  id: 'k1',
  personalityId: 'p1',
  topic: 'tea',
  content: 'Green',
  source: 'user',
  confidence: 0.8,
  createdAt: 0,
  updatedAt: 0,
};

/** The knowledge routes in crates/sy-core/src/routes/brain.rs */
describe('the knowledge of a personality', () => {
  let answers: Record<string, () => Response>;
  const sent: { route: string; body: unknown }[] = [];
  let listed: URLSearchParams;

  beforeEach(() => {
    sent.length = 0;
    answers = {
      'GET /brain/knowledge': () => Response.json({ knowledge: [entry] }),
      'GET /soul/skills': () => Response.json({ skills: [] }),
      'POST /brain/knowledge': () => Response.json({ knowledge: entry, entry }, { status: 201 }),
      'PUT /brain/knowledge/k1': () => Response.json({ knowledge: entry }),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        const [path, query] = url.split('?');
        const route = `${init?.method ?? 'GET'} ${path.replace('/api/v1', '')}`;
        if (route === 'GET /brain/knowledge') listed = new URLSearchParams(query);
        if (init?.body) sent.push({ route, body: JSON.parse(init.body as string) });
        return Promise.resolve(answers[route]?.() ?? Response.json({}));
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function renderSection() {
    const props = {
      personalityId: 'p1',
      activeHours: { enabled: false, start: '', end: '', daysOfWeek: [], timezone: 'UTC' },
      thinkingConfig: { enabled: false, budgetTokens: 0 },
      reasoningConfig: { enabled: false, effort: 'low' },
      contextOverflowStrategy: 'summarise',
      costBudget: {},
      maxPromptTokens: null,
      globalMaxPromptTokens: 16000,
      knowledgeMode: 'rag',
      notebookTokenBudget: null,
      defaultModel: null,
      modelFallbacks: [],
      proactiveConfig: {
        enabled: false,
        builtins: {},
        builtinModes: {},
        learning: { enabled: false, minConfidence: 0 },
      },
    } as unknown as ComponentProps<typeof BrainSection>;
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter>
          <BrainSection {...props} />
        </MemoryRouter>
      </QueryClientProvider>
    );
    for (const title of [/^Brain/, /^Knowledge/]) {
      if (!screen.queryByPlaceholderText('Topic')) {
        await userEvent.click(screen.getByRole('button', { name: title }));
      }
    }
    await screen.findByText('Green');
  }

  it('includes what belongs to no personality, and more than the 20 the server lists unasked', async () => {
    answers['GET /brain/knowledge'] = () =>
      Response.json({
        knowledge: [
          entry,
          { ...entry, id: 'k2', topic: 'milk', content: 'For everyone', personalityId: null },
        ],
      });
    await renderSection();
    expect(screen.getByText('For everyone')).toBeInTheDocument();
    expect(Object.fromEntries(listed)).toEqual({ personalityId: 'p1', limit: '100' });
  });

  it('is taught, and keeps what was typed when the server refuses it', async () => {
    answers['POST /brain/knowledge'] = () =>
      Response.json({ error: 'Content too long: 5000 > 4096' }, { status: 400 });
    await renderSection();
    const topic = screen.getByPlaceholderText('Topic');
    const content = screen.getByPlaceholderText('Content');
    await userEvent.type(topic, 'coffee');
    await userEvent.type(content, 'Black');
    await userEvent.click(screen.getByText('Teach', { selector: 'button' }));
    expect(await screen.findByText(/Content too long/)).toBeInTheDocument();
    expect(topic).toHaveValue('coffee');
    expect(content).toHaveValue('Black');

    answers['POST /brain/knowledge'] = () =>
      Response.json({ knowledge: entry, entry }, { status: 201 });
    await userEvent.click(screen.getByText('Teach', { selector: 'button' }));
    await vi.waitFor(() => {
      expect(topic).toHaveValue('');
    });
    expect(screen.queryByText(/Content too long/)).not.toBeInTheDocument();
    expect(sent.at(-1)).toEqual({
      route: 'POST /brain/knowledge',
      body: { topic: 'coffee', content: 'Black' },
    });
  });

  it('is edited, and stays open for editing when the server refuses it', async () => {
    answers['PUT /brain/knowledge/k1'] = () =>
      Response.json({ error: 'Knowledge entry not found' }, { status: 404 });
    await renderSection();
    await userEvent.click(screen.getByTitle('Edit'));
    const editor = screen.getByDisplayValue('Green');
    await userEvent.type(editor, ' tea');
    await userEvent.click(screen.getByText('Save'));
    expect(await screen.findByText(/Knowledge entry not found/)).toBeInTheDocument();
    expect(editor).toHaveValue('Green tea');
    expect(sent.at(-1)).toEqual({
      route: 'PUT /brain/knowledge/k1',
      body: { content: 'Green tea', confidence: 0.8 },
    });

    await userEvent.click(screen.getByText('Cancel'));
    expect(screen.queryByText(/Knowledge entry not found/)).not.toBeInTheDocument();
  });

  it('says why it was not deleted, not why an edit before that was refused', async () => {
    answers['PUT /brain/knowledge/k1'] = () =>
      Response.json({ error: 'Content too long' }, { status: 400 });
    answers['DELETE /brain/knowledge/k1'] = () =>
      Response.json({ error: 'Database not available' }, { status: 503 });
    await renderSection();
    await userEvent.click(screen.getByTitle('Edit'));
    await userEvent.click(screen.getByText('Save'));
    expect(await screen.findByText(/Content too long/)).toBeInTheDocument();
    await userEvent.click(screen.getByText('Cancel'));
    await userEvent.click(screen.getByTitle('Delete'));
    await userEvent.click(screen.getByText('Delete', { selector: 'button' }));
    expect(await screen.findByText(/Database not available/)).toBeInTheDocument();
    expect(screen.queryByText(/Content too long/)).not.toBeInTheDocument();
    expect(screen.getByText('Green')).toBeInTheDocument();
  });
});
