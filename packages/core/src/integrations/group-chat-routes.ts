/**
 * Group Chat Routes — REST API for the unified Group Chat View.
 *
 * GET  /api/v1/group-chat/channels
 * GET  /api/v1/group-chat/channels/:integrationId/:chatId/messages
 * POST /api/v1/group-chat/channels/:integrationId/:chatId/messages
 * GET    /api/v1/group-chat/drafts
 * POST   /api/v1/group-chat/drafts/:id/send
 * DELETE /api/v1/group-chat/drafts/:id
 *
 * ADR 086
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { GroupChatStorage } from './group-chat-storage.js';
import type { IntegrationManager } from './manager.js';
import type { IntegrationStorage } from './storage.js';
import { replyMetadata } from './reply-metadata.js';
import { sendError, toErrorMessage } from '../utils/errors.js';
import { parsePagination } from '../utils/pagination.js';

export interface GroupChatRoutesOptions {
  groupChatStorage: GroupChatStorage;
  integrationManager: IntegrationManager;
  integrationStorage: IntegrationStorage;
}

/** How long a message of the user waits for the platform's rate limit. */
const SEND_WAIT_MS = 10_000;
/** How far back to look for the message that a reply answers. */
const LAST_MESSAGES = 20;

export function registerGroupChatRoutes(app: FastifyInstance, opts: GroupChatRoutesOptions): void {
  const { groupChatStorage, integrationManager, integrationStorage } = opts;

  // ── Channel listing ──────────────────────────────────────────────────────

  app.get(
    '/api/v1/group-chat/channels',
    async (
      request: FastifyRequest<{
        Querystring: {
          platform?: string;
          integrationId?: string;
          limit?: string;
          offset?: string;
        };
      }>
    ) => {
      const { platform, integrationId } = request.query;
      const { limit, offset } = parsePagination(request.query);
      return groupChatStorage.listChannels({
        platform,
        integrationId,
        limit,
        offset,
      });
    }
  );

  // ── Messages in a channel ────────────────────────────────────────────────

  app.get(
    '/api/v1/group-chat/channels/:integrationId/:chatId/messages',
    async (
      request: FastifyRequest<{
        Params: { integrationId: string; chatId: string };
        Querystring: { limit?: string; offset?: string; before?: string };
      }>,
      reply: FastifyReply
    ) => {
      const { integrationId, chatId } = request.params;
      const { limit: _limit, offset: _offset, before } = request.query;

      // Validate integration exists
      const integration = await integrationManager.getIntegration(integrationId);
      if (!integration) {
        return sendError(reply, 404, `Integration not found: ${integrationId}`);
      }

      const pagination = parsePagination(request.query);
      return groupChatStorage.listMessages(integrationId, chatId, {
        limit: pagination.limit,
        offset: pagination.offset,
        before: before ? Number(before) : undefined,
      });
    }
  );

  // ── Send a message to a channel ──────────────────────────────────────────

  app.post(
    '/api/v1/group-chat/channels/:integrationId/:chatId/messages',
    async (
      request: FastifyRequest<{
        Params: { integrationId: string; chatId: string };
        Body: { text: string };
      }>,
      reply: FastifyReply
    ) => {
      const { integrationId, chatId } = request.params;
      const { text } = request.body;

      if (!text || typeof text !== 'string' || !text.trim()) {
        return sendError(reply, 400, 'text is required');
      }

      const integration = await integrationManager.getIntegration(integrationId);
      if (!integration) {
        return sendError(reply, 404, `Integration not found: ${integrationId}`);
      }

      try {
        // A mail needs the address and a Slack answer the thread of what it answers
        const last = (
          await integrationStorage.listChatMessages(integrationId, chatId, { limit: LAST_MESSAGES })
        ).find((message) => message.direction === 'inbound');
        await integrationManager.sendMessage(
          integrationId,
          chatId,
          text.trim(),
          { ...(last && replyMetadata(last)), source: 'group_chat_dashboard' },
          { waitMs: SEND_WAIT_MS }
        );
        return reply.code(201).send({ success: true, integrationId, chatId, text: text.trim() });
      } catch (err) {
        return sendError(reply, 500, toErrorMessage(err));
      }
    }
  );

  // ── Drafts ───────────────────────────────────────────────────────────────
  // What a personality with the integration access "draft" or "suggest" wants to answer.
  // It leaves the server only when a user sends it here.

  app.get(
    '/api/v1/group-chat/drafts',
    async (request: FastifyRequest<{ Querystring: { limit?: string; offset?: string } }>) =>
      integrationStorage.listPendingDrafts(parsePagination(request.query).limit)
  );

  app.post(
    '/api/v1/group-chat/drafts/:id/send',
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: { text?: string } | undefined }>,
      reply: FastifyReply
    ) => {
      const { id } = request.params;
      const text = request.body?.text;
      if (text !== undefined && (typeof text !== 'string' || !text.trim())) {
        return sendError(reply, 400, 'text must not be empty');
      }

      const draft = await integrationStorage.decideDraft(id, 'sent', userOf(request), text?.trim());
      if (!draft) return sendError(reply, 404, 'No waiting draft with this id');
      try {
        await integrationManager.sendMessage(
          draft.integrationId,
          draft.chatId,
          draft.text,
          draft.metadata,
          { waitMs: SEND_WAIT_MS, personalityId: draft.personalityId }
        );
      } catch (err) {
        await integrationStorage.reopenDraft(id);
        return sendError(reply, 502, `The draft was not sent: ${toErrorMessage(err)}`);
      }
      return { success: true, integrationId: draft.integrationId, chatId: draft.chatId };
    }
  );

  app.delete(
    '/api/v1/group-chat/drafts/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const { id } = request.params;
      const draft = await integrationStorage.decideDraft(id, 'discarded', userOf(request));
      if (!draft) return sendError(reply, 404, 'No waiting draft with this id');
      return reply.code(204).send();
    }
  );
}

function userOf(request: FastifyRequest): string {
  return request.authUser?.userId ?? 'api';
}
