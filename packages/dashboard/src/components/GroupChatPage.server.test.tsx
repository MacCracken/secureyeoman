// @vitest-environment jsdom
/** Replies against the answers of crates/sy-core/src/routes/group_chat.rs. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GroupChatPage } from './GroupChatPage';
import { mockServer, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';

const channel = (chatId: string, integrationName: string) => ({
  integrationId: 'int-1',
  chatId,
  platform: 'github',
  integrationName,
  lastMessageAt: 1_760_000_000_000,
  lastMessageText: null,
  messageCount: 1,
  unrepliedCount: 0,
  personalityId: null,
  personalityName: null,
});

const sent = (text: string) => ({
  id: 'm1',
  integrationId: 'int-1',
  chatId: 'org/app#7',
  platform: 'github',
  direction: 'outbound',
  senderId: 'agent',
  senderName: 'SecureYeoman',
  text,
  attachments: [],
  metadata: {},
  timestamp: 1_760_000_000_000,
  personalityId: null,
  personalityName: null,
});

const MESSAGES = `/group-chat/channels/int-1/${encodeURIComponent('org/app#7')}/messages`;

beforeEach(() => {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function open(more: Record<string, unknown> = {}) {
  const server = mockServer({
    'GET /integrations/platforms': { platforms: ['github', 'gmail'] },
    'GET /group-chat/channels': {
      channels: [channel('org/app#7', 'Issue seven'), channel('org/app#8', 'Issue eight')],
      total: 2,
    },
    [`GET ${MESSAGES}`]: { messages: [], total: 0 },
    [`GET ${MESSAGES.replace('7', '8')}`]: { messages: [], total: 0 },
    ...more,
  });
  renderWithQuery(<GroupChatPage />);
  return server;
}

describe('GroupChatPage replies', () => {
  it('sends a reply and shows it in the thread', async () => {
    const server = open();
    server.routes[`POST ${MESSAGES}`] = () => {
      server.routes[`GET ${MESSAGES}`] = { messages: [sent('On it')], total: 1 };
      return reply(201, {
        success: true,
        integrationId: 'int-1',
        chatId: 'org/app#7',
        text: 'On it',
      });
    };
    await userEvent.click(await screen.findByText('Issue seven'));
    const box = await screen.findByLabelText('Reply message');
    await userEvent.type(box, ' On it{Enter}');
    expect(await screen.findByText('On it')).toBeInTheDocument();
    expect(server.to(`POST ${MESSAGES}`).map((c) => c.body)).toEqual([{ text: 'On it' }]);
    await waitFor(() => {
      expect(box).toHaveValue('');
    });
  });

  it('keeps a reply that was refused, and says why', async () => {
    const refusal =
      "The access mode of this github account is 'suggest' — changing anything with it requires 'auto' mode.";
    const server = open();
    server.routes[`POST ${MESSAGES}`] = reply(403, { error: refusal });
    await userEvent.click(await screen.findByText('Issue seven'));
    await userEvent.type(await screen.findByLabelText('Reply message'), 'On it');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      `The message was not sent: ${refusal}`
    );
    expect(screen.getByLabelText('Reply message')).toHaveValue('On it');
  });

  it('does not carry a reply over to another channel', async () => {
    open();
    await userEvent.click(await screen.findByText('Issue seven'));
    await userEvent.type(await screen.findByLabelText('Reply message'), 'Only for seven');
    await userEvent.click(screen.getByText('Issue eight'));
    expect(await screen.findByLabelText('Reply message')).toHaveValue('');
  });
});

/** Against the answers of packages/core/src/integrations/group-chat-routes.ts. */
describe('GroupChatPage drafts', () => {
  const draft = {
    id: 'd1',
    integrationId: 'int-1',
    chatId: 'org/app#7',
    mode: 'draft',
    question: 'Can you come on Monday?',
    senderName: 'Ann',
    text: 'Yes.',
    platform: 'github',
    integrationName: 'Issue seven',
    personalityName: 'Friday',
    metadata: {},
    createdAt: 1_760_000_000_000,
  };

  function openWithDraft() {
    const server = open({ 'GET /group-chat/drafts': { drafts: [draft], total: 1 } });
    const gone = () => {
      server.routes['GET /group-chat/drafts'] = { drafts: [], total: 0 };
    };
    return { server, gone };
  }

  it('shows what the assistant wants to answer and sends it as edited', async () => {
    const { server, gone } = openWithDraft();
    server.routes['POST /group-chat/drafts/d1/send'] = () => {
      gone();
      return { success: true };
    };
    const box = await screen.findByLabelText('Answer to Ann');
    expect(screen.getByText('Can you come on Monday?')).toBeInTheDocument();
    await userEvent.clear(box);
    await userEvent.type(box, 'At nine.');
    await userEvent.click(screen.getByRole('button', { name: 'Send answer' }));
    await waitFor(() => {
      expect(screen.queryByTestId('draft')).not.toBeInTheDocument();
    });
    expect(server.to('POST /group-chat/drafts/d1/send').map((c) => c.body)).toEqual([
      { text: 'At nine.' },
    ]);
  });

  it('keeps an answer that could not be sent, and lets the user discard it in its channel', async () => {
    const { server, gone } = openWithDraft();
    server.routes['POST /group-chat/drafts/d1/send'] = reply(502, {
      message: 'The draft was not sent: Integration int-1 is not running',
    });
    server.routes['DELETE /group-chat/drafts/d1'] = () => {
      gone();
      return reply(204);
    };
    await userEvent.click((await screen.findAllByText('Issue seven'))[0]!);
    await userEvent.click(await screen.findByRole('button', { name: 'Send answer' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('is not running');

    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => {
      expect(screen.queryByTestId('draft')).not.toBeInTheDocument();
    });
    expect(server.to('DELETE /group-chat/drafts/d1')).toHaveLength(1);
  });

  it('is quiet on a server that has no drafts', async () => {
    open();
    expect(await screen.findByText('Issue seven')).toBeInTheDocument();
    expect(await screen.findByText('Select a conversation to view messages')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
