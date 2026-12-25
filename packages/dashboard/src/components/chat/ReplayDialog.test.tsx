import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ReplayDialog } from './ReplayDialog';

vi.mock('../../api/client', () => ({
  replayConversation: vi.fn(),
  fetchReplayJob: vi.fn(),
  getAccessToken: vi.fn(() => null),
}));

const { replayConversation, fetchReplayJob } = await import('../../api/client');

const job = (status: 'running' | 'completed' | 'failed', errorMessage: string | null = null) => ({
  id: 'job-1',
  status,
  sourceConversationIds: ['conv-1'],
  replayModel: 'gpt-4',
  replayProvider: 'openai',
  replayPersonalityId: null,
  totalConversations: 1,
  completedConversations: status === 'completed' ? 1 : 0,
  failedConversations: status === 'failed' ? 1 : 0,
  errorMessage,
  createdAt: 0,
  updatedAt: 0,
});

function renderDialog(props?: Partial<Parameters<typeof ReplayDialog>[0]>) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ReplayDialog conversationId="conv-1" open={true} onClose={vi.fn()} {...props} />
    </QueryClientProvider>
  );
}

describe('ReplayDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders when open', () => {
    renderDialog();
    expect(screen.getByTestId('replay-dialog')).toBeInTheDocument();
    expect(screen.getByText('Replay Conversation')).toBeInTheDocument();
  });

  it('does not render when closed', () => {
    renderDialog({ open: false });
    expect(screen.queryByTestId('replay-dialog')).not.toBeInTheDocument();
  });

  it('submit button disabled without model/provider', () => {
    renderDialog();
    expect(screen.getByTestId('replay-submit')).toBeDisabled();
  });

  it('calls onClose when cancel clicked', async () => {
    const onClose = vi.fn();
    renderDialog({ onClose });
    const user = userEvent.setup();
    await user.click(screen.getByText('Cancel'));
    expect(onClose).toHaveBeenCalled();
  });

  async function submit() {
    const user = userEvent.setup();
    await user.type(screen.getByTestId('replay-model-input'), 'gpt-4');
    await user.type(screen.getByTestId('replay-provider-input'), 'openai');
    await user.click(screen.getByTestId('replay-submit'));
  }

  it('opens the replay when the server has asked every question', async () => {
    const onReplayDone = vi.fn();
    vi.mocked(replayConversation).mockResolvedValue({
      replayConversationId: 'replay-1',
      replayJobId: 'job-1',
    });
    vi.mocked(fetchReplayJob)
      .mockResolvedValueOnce(job('running'))
      .mockResolvedValue(job('completed'));

    renderDialog({ onReplayDone });
    await submit();

    expect(replayConversation).toHaveBeenCalledWith('conv-1', {
      model: 'gpt-4',
      provider: 'openai',
      personalityId: undefined,
    });
    expect(await screen.findByTestId('replay-running')).toBeInTheDocument();
    expect(screen.getByTestId('replay-submit')).toBeDisabled();
    expect(onReplayDone).not.toHaveBeenCalled();
    await waitFor(
      () => {
        expect(onReplayDone).toHaveBeenCalledWith('replay-1');
      },
      { timeout: 4_000 }
    );
    expect(fetchReplayJob).toHaveBeenCalledWith('job-1');
  });

  it('shows why a replay was refused or failed', async () => {
    vi.mocked(replayConversation).mockRejectedValueOnce(new Error('No user messages to replay'));
    renderDialog();
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('No user messages to replay');

    vi.mocked(replayConversation).mockResolvedValue({
      replayConversationId: 'replay-1',
      replayJobId: 'job-1',
    });
    vi.mocked(fetchReplayJob).mockResolvedValue(job('failed', 'openai: model not found'));
    await userEvent.click(screen.getByTestId('replay-submit'));
    expect(await screen.findByText('openai: model not found')).toBeInTheDocument();
    expect(screen.getByTestId('replay-submit')).toBeEnabled();
  });
});
