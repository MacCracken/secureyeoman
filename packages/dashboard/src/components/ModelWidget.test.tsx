// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ModelWidget } from './ModelWidget';
import { createModelInfoResponse } from '../test/mocks';

// ── Mock API client ──────────────────────────────────────────────
vi.mock('../api/client', () => ({
  fetchModelInfo: vi.fn(),
  switchModel: vi.fn(),
  fetchOllamaPull: vi.fn(),
  deleteOllamaModel: vi.fn(),
  fetchModelHealth: vi.fn(),
}));

import * as api from '../api/client';

const mockFetchModelInfo = vi.mocked(api.fetchModelInfo);
const mockSwitchModel = vi.mocked(api.switchModel);
const mockFetchModelHealth = vi.mocked(api.fetchModelHealth);
const mockFetchOllamaPull = vi.mocked(api.fetchOllamaPull);
const mockDeleteOllamaModel = vi.mocked(api.deleteOllamaModel);

const CURRENT = createModelInfoResponse().current.model;
// The other model of the current provider: listed, but not named as the current one
const OTHER = createModelInfoResponse().available.anthropic[1].model;

// ── Helpers ──────────────────────────────────────────────────────

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
    },
  });
}

function renderComponent(
  onClose = vi.fn(),
  props: Partial<React.ComponentProps<typeof ModelWidget>> = {}
) {
  const qc = createQueryClient();
  return {
    onClose,
    ...render(
      <QueryClientProvider client={qc}>
        <ModelWidget onClose={onClose} {...props} />
      </QueryClientProvider>
    ),
  };
}

// ── Tests ────────────────────────────────────────────────────────

describe('ModelWidget', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockFetchModelInfo.mockResolvedValue(createModelInfoResponse());
    mockSwitchModel.mockResolvedValue({ success: true, model: 'openai/gpt-4o' });
    mockFetchModelHealth.mockResolvedValue({ status: 'degraded', ollama: 'unavailable' });
  });

  it('renders current model info', async () => {
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText('Model Selection')).toBeInTheDocument();
    });

    expect(screen.getByText('Current Model')).toBeInTheDocument();
    // The model name appears in both the current section and the list, so use getAllByText
    const modelElements = screen.getAllByText(CURRENT);
    expect(modelElements.length).toBeGreaterThanOrEqual(1);
  });

  it('shows provider sections', async () => {
    renderComponent();

    await waitFor(() => {
      // Use getAllByText since "Anthropic" appears in current model badge too
      const elements = screen.getAllByText(/Anthropic/);
      expect(elements.length).toBeGreaterThanOrEqual(1);
    });

    expect(screen.getByText(/OpenAI/)).toBeInTheDocument();
    expect(screen.getByText(/Ollama/)).toBeInTheDocument();
  });

  it('calls switchModel when a different model is clicked', async () => {
    const user = userEvent.setup();
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText(/OpenAI/)).toBeInTheDocument();
    });

    // Expand OpenAI section
    await user.click(screen.getByText(/OpenAI/));

    // Click gpt-4o
    await waitFor(() => {
      expect(screen.getByText('gpt-4o')).toBeInTheDocument();
    });
    await user.click(screen.getByText('gpt-4o'));

    expect(mockSwitchModel).toHaveBeenCalled();
    const call = mockSwitchModel.mock.calls[0][0];
    expect(call).toEqual({ provider: 'openai', model: 'gpt-4o' });
  });

  it('shows pricing information for models', async () => {
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText(/\$3 \/ \$15 per 1M tokens/)).toBeInTheDocument();
    });
  });

  it('shows free label for ollama', async () => {
    const user = userEvent.setup();
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText(/Ollama/)).toBeInTheDocument();
    });

    await user.click(screen.getByText(/Ollama/));

    await waitFor(() => {
      expect(screen.getByText('Free')).toBeInTheDocument();
    });
  });

  // ── Collapse / Expand ───────────────────────────────────────────

  it('auto-expands current provider and shows its models', async () => {
    renderComponent();

    // Current provider is anthropic — its models should be visible after load
    // Use the other model, which only appears in the expandable list (not in the Current Model header)
    await waitFor(() => {
      expect(screen.getByText(OTHER)).toBeInTheDocument();
    });
  });

  it('collapses the current provider when clicked', async () => {
    const user = userEvent.setup();
    renderComponent();

    // Wait for models to appear (provider auto-expanded)
    // Use the other model, which only appears in the expandable list
    await waitFor(() => {
      expect(screen.getByText(OTHER)).toBeInTheDocument();
    });

    // Click Anthropic header to collapse
    const anthropicButtons = screen.getAllByText(/Anthropic/);
    const providerButton = anthropicButtons.find((el) =>
      el.closest('button')?.classList.contains('w-full')
    )!;
    await user.click(providerButton);

    // Model list items should no longer be visible
    await waitFor(() => {
      expect(screen.queryByText(OTHER)).not.toBeInTheDocument();
    });
  });

  it('expands a collapsed provider when clicked', async () => {
    const user = userEvent.setup();
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText(/OpenAI/)).toBeInTheDocument();
    });

    // OpenAI should be collapsed initially — no model visible
    expect(screen.queryByText('gpt-4o')).not.toBeInTheDocument();

    // Click to expand
    await user.click(screen.getByText(/OpenAI/));

    await waitFor(() => {
      expect(screen.getByText('gpt-4o')).toBeInTheDocument();
    });
  });

  it('collapses an expanded non-current provider when clicked again', async () => {
    const user = userEvent.setup();
    renderComponent();

    await waitFor(() => {
      expect(screen.getByText(/OpenAI/)).toBeInTheDocument();
    });

    // Expand OpenAI
    await user.click(screen.getByText(/OpenAI/));
    await waitFor(() => {
      expect(screen.getByText('gpt-4o')).toBeInTheDocument();
    });

    // Collapse OpenAI
    await user.click(screen.getByText(/OpenAI/));
    await waitFor(() => {
      expect(screen.queryByText('gpt-4o')).not.toBeInTheDocument();
    });
  });

  it('can re-expand the current provider after collapsing', async () => {
    const user = userEvent.setup();
    renderComponent();

    // Wait for auto-expand — use the other model, which only appears in the list
    await waitFor(() => {
      expect(screen.getByText(OTHER)).toBeInTheDocument();
    });

    // Collapse
    const anthropicButtons = screen.getAllByText(/Anthropic/);
    const providerButton = anthropicButtons.find((el) =>
      el.closest('button')?.classList.contains('w-full')
    )!;
    await user.click(providerButton);
    await waitFor(() => {
      expect(screen.queryByText(OTHER)).not.toBeInTheDocument();
    });

    // Re-expand
    await user.click(providerButton);
    await waitFor(() => {
      expect(screen.getByText(OTHER)).toBeInTheDocument();
    });
  });

  // ── What the server sends and refuses ──────────────────────────

  it('says so when a price or the temperature is not known', async () => {
    mockFetchModelInfo.mockResolvedValue({
      current: {
        provider: 'anthropic',
        model: 'claude-x',
        maxTokens: 8192,
        temperature: null,
        localFirst: false,
      },
      available: {
        anthropic: [
          {
            provider: 'anthropic',
            model: 'claude-x',
            name: 'Claude X',
            inputPer1M: null,
            outputPer1M: null,
          },
        ],
      },
    });
    renderComponent();
    expect(await screen.findByText('Price not known')).toBeInTheDocument();
    expect(screen.getByText('max tokens: 8192')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('null');
  });

  it('refreshes the model info after a switch, and shows why a switch was refused', async () => {
    const user = userEvent.setup();
    renderComponent();
    await user.click(await screen.findByText(OTHER));
    await waitFor(() => {
      expect(mockFetchModelInfo).toHaveBeenCalledTimes(2);
    });

    mockSwitchModel.mockRejectedValue(new Error('ANTHROPIC_API_KEY is not set'));
    await user.click(screen.getByText(OTHER));
    expect(await screen.findByRole('alert')).toHaveTextContent('ANTHROPIC_API_KEY is not set');
  });

  it('shows why the models could not be loaded', async () => {
    mockFetchModelInfo.mockRejectedValue(new Error('Database not available'));
    renderComponent();
    expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
  });

  it('says that a personality with a model of its own does not use the chosen one', async () => {
    renderComponent(undefined, {
      ownModelOf: { name: 'FRIDAY', defaultModel: { provider: 'openai', model: 'gpt-4o' } },
    });
    expect(
      await screen.findByText(/FRIDAY has a model of its own and answers with openai\/gpt-4o/)
    ).toBeInTheDocument();
  });

  it('does not offer local-first, which the server stores but does not apply', async () => {
    renderComponent();
    expect(await screen.findByText(/Ollama/)).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  // ── Ollama ──────────────────────────────────────────────────────

  async function openOllama(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByText(/Ollama/));
    return screen.getByPlaceholderText('e.g. llama3:8b');
  }

  it('tells whether Ollama answers', async () => {
    renderComponent();
    expect(await screen.findByTitle('Ollama does not answer')).toBeInTheDocument();
  });

  it('offers to pull the first model of an Ollama that has none', async () => {
    const { available, current } = createModelInfoResponse();
    mockFetchModelInfo.mockResolvedValue({
      current,
      available: { anthropic: available.anthropic },
    });
    mockFetchModelHealth.mockResolvedValue({ status: 'ok', ollama: 'ok' });
    renderComponent();
    expect(await openOllama(userEvent.setup())).toBeInTheDocument();
    expect(screen.getByTitle('Ollama is running')).toBeInTheDocument();
  });

  it('shows the progress and the end of a download', async () => {
    let finish!: () => void;
    const rest = new Promise<void>((resolve) => (finish = resolve));
    mockFetchOllamaPull.mockImplementation(async function* () {
      yield { status: 'pulling 8eeb52dfb3bb', total: 200, completed: 50 };
      await rest;
      yield { status: 'success' };
    });
    const user = userEvent.setup();
    renderComponent();
    await user.type(await openOllama(user), 'llama3:8b{enter}');
    expect(mockFetchOllamaPull).toHaveBeenCalledWith('llama3:8b');
    expect(await screen.findByText('25%')).toBeInTheDocument();
    finish();
    expect(await screen.findByText(/Pulled successfully/)).toBeInTheDocument();
    expect(mockFetchModelInfo).toHaveBeenCalledTimes(2);
  });

  it('lists a downloaded model, though the server answers with an old list at first', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mockFetchOllamaPull.mockImplementation(async function* () {
        yield { status: 'success' };
      });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderComponent();
      await user.type(await openOllama(user), 'tiny{enter}');
      expect(await screen.findByText(/Pulled successfully/)).toBeInTheDocument();

      const later = createModelInfoResponse();
      const [local] = later.available.ollama;
      later.available.ollama.push({ ...local, model: 'tiny:latest' });
      mockFetchModelInfo.mockResolvedValue(later);
      expect(screen.queryByText('tiny:latest')).not.toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(11_000));
      expect(await screen.findByText('tiny:latest')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['refused', [], 'Failed to connect to Ollama'],
    ['reported in the stream', [{ error: 'pull model manifest: file does not exist' }], null],
    ['cut off', [{ status: 'pulling manifest' }], null],
  ])('shows a download that was %s', async (_how, lines, refusal) => {
    mockFetchOllamaPull.mockImplementation(async function* () {
      if (refusal) throw new Error(refusal);
      yield* lines;
    });
    const user = userEvent.setup();
    renderComponent();
    const input = await openOllama(user);
    await user.type(input, 'nope{enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      refusal ?? lines[0].error ?? 'The download ended before it was complete'
    );
    expect(input).toHaveValue('nope');
    expect(screen.queryByText(/Pulled successfully/)).not.toBeInTheDocument();
  });

  it('removes a deleted model from the list, and says why one was not deleted', async () => {
    const user = userEvent.setup();
    renderComponent();
    await openOllama(user);
    mockDeleteOllamaModel.mockRejectedValueOnce(new Error('Failed to connect to Ollama'));
    await user.click(screen.getByTitle('Remove local'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Failed to remove local: Failed to connect to Ollama'
    );

    mockDeleteOllamaModel.mockResolvedValueOnce(undefined);
    await user.click(screen.getByTitle('Remove local'));
    await waitFor(() => {
      expect(screen.queryByTitle('Remove local')).not.toBeInTheDocument();
    });
    expect(mockDeleteOllamaModel.mock.lastCall?.[0]).toBe('local');
  });
});
