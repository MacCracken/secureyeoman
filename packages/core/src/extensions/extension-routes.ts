/**
 * Extension Routes — REST API for extension lifecycle hooks system.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { ExtensionManager } from './manager.js';
import type { HookPoint, HookSemantics } from './types.js';
import { sendError, toErrorMessage } from '../utils/errors.js';
import { withoutSecret } from '../utils/crypto.js';
import { parsePagination } from '../utils/pagination.js';

export function registerExtensionRoutes(
  app: FastifyInstance,
  opts: { extensionManager: ExtensionManager }
): void {
  const { extensionManager } = opts;

  // ── Extension routes ─────────────────────────────────────────

  app.get('/api/v1/extensions', async () => {
    const extensions = await extensionManager.getExtensions();
    return { extensions };
  });

  app.post(
    '/api/v1/extensions',
    async (
      request: FastifyRequest<{
        Body: {
          id?: string;
          name: string;
          version: string;
          hooks: {
            point: HookPoint;
            semantics: HookSemantics;
            priority?: number;
          }[];
        };
      }>,
      reply: FastifyReply
    ) => {
      try {
        const manifest = {
          id: request.body.id ?? '',
          name: request.body.name,
          version: request.body.version,
          hooks: request.body.hooks ?? [],
        };
        const extension = await extensionManager.registerExtension(manifest);
        return reply.code(201).send({ extension });
      } catch (err) {
        return sendError(reply, 400, toErrorMessage(err));
      }
    }
  );

  app.delete(
    '/api/v1/extensions/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const removed = await extensionManager.removeExtension(request.params.id);
      if (!removed) {
        return sendError(reply, 404, 'Extension not found');
      }
      return reply.code(204).send();
    }
  );

  // ── Hook routes ──────────────────────────────────────────────

  app.get(
    '/api/v1/extensions/hooks',
    async (
      request: FastifyRequest<{
        Querystring: {
          extensionId?: string;
          hookPoint?: string;
        };
      }>
    ) => {
      const hooks = extensionManager.getRegisteredHooks();
      const q = request.query;

      const filtered = hooks.filter((h) => {
        if (q.extensionId && h.extensionId !== q.extensionId) return false;
        if (q.hookPoint && h.hookPoint !== q.hookPoint) return false;
        return true;
      });

      return {
        hooks: filtered.map((h) => ({
          id: h.id,
          hookPoint: h.hookPoint,
          extensionId: h.extensionId,
          priority: h.priority,
          semantics: h.semantics,
        })),
      };
    }
  );

  app.post(
    '/api/v1/extensions/hooks',
    async (
      request: FastifyRequest<{
        Body: {
          hookPoint: HookPoint;
          extensionId?: string;
          priority?: number;
          semantics?: HookSemantics;
        };
      }>,
      reply: FastifyReply
    ) => {
      try {
        const hookId = extensionManager.registerHook(
          request.body.hookPoint,
          async () => ({ vetoed: false, errors: [] }),
          {
            extensionId: request.body.extensionId,
            priority: request.body.priority,
            semantics: request.body.semantics,
          }
        );
        return reply.code(201).send({ hookId });
      } catch (err) {
        return sendError(reply, 400, toErrorMessage(err));
      }
    }
  );

  app.delete(
    '/api/v1/extensions/hooks/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      extensionManager.unregisterHook(request.params.id);
      return reply.code(204).send();
    }
  );

  // ── Webhook routes ───────────────────────────────────────────

  app.get('/api/v1/extensions/webhooks', async () => {
    const webhooks = await extensionManager.getWebhooks();
    return { webhooks: webhooks.map(withoutSecret) };
  });

  app.post(
    '/api/v1/extensions/webhooks',
    async (
      request: FastifyRequest<{
        Body: {
          url: string;
          hookPoints: HookPoint[];
          secret?: string;
          enabled?: boolean;
        };
      }>,
      reply: FastifyReply
    ) => {
      try {
        const webhook = await extensionManager.registerWebhook({
          url: request.body.url,
          hookPoints: request.body.hookPoints,
          secret: request.body.secret,
          enabled: request.body.enabled ?? true,
        });
        return reply.code(201).send({ webhook: withoutSecret(webhook) });
      } catch (err) {
        return sendError(reply, 400, toErrorMessage(err));
      }
    }
  );

  app.put(
    '/api/v1/extensions/webhooks/:id',
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: {
          url?: string;
          hookPoints?: HookPoint[];
          secret?: string;
          enabled?: boolean;
        };
      }>,
      reply: FastifyReply
    ) => {
      const updated = await extensionManager.storage.updateWebhook(request.params.id, {
        ...request.body,
        // Not given or null keeps the secret, an empty one takes it away
        secret: request.body.secret ?? undefined,
      });
      if (!updated) {
        return sendError(reply, 404, 'Webhook not found');
      }
      return { webhook: withoutSecret(updated) };
    }
  );

  app.delete(
    '/api/v1/extensions/webhooks/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const removed = await extensionManager.removeWebhook(request.params.id);
      if (!removed) {
        return sendError(reply, 404, 'Webhook not found');
      }
      return reply.code(204).send();
    }
  );

  // ── Hook debugger routes ─────────────────────────────────────

  app.get(
    '/api/v1/extensions/hooks/log',
    async (
      request: FastifyRequest<{
        Querystring: { hookPoint?: string; limit?: string };
      }>
    ) => {
      const hookPoint = request.query.hookPoint as HookPoint | undefined;
      const { limit } = parsePagination(request.query, { defaultLimit: 100 });
      const entries = extensionManager.getExecutionLog(hookPoint, limit);
      return { entries };
    }
  );

  app.post(
    '/api/v1/extensions/hooks/test',
    async (
      request: FastifyRequest<{
        Body: { hookPoint: HookPoint; data?: unknown };
      }>,
      reply: FastifyReply
    ) => {
      try {
        const startTime = Date.now();
        const result = await extensionManager.testEmit(request.body.hookPoint, request.body.data);
        return { result, durationMs: Date.now() - startTime };
      } catch (err) {
        return sendError(reply, 400, toErrorMessage(err));
      }
    }
  );

  // ── Discovery route ──────────────────────────────────────────

  app.post(
    '/api/v1/extensions/discover',
    async (
      request: FastifyRequest<{
        Body: {
          directory?: string;
        };
      }>,
      reply: FastifyReply
    ) => {
      try {
        const manifests = await extensionManager.discoverExtensions(request.body?.directory);
        return { manifests, count: manifests.length };
      } catch (err) {
        return sendError(reply, 400, toErrorMessage(err));
      }
    }
  );

  // ── Config route ─────────────────────────────────────────────

  app.get('/api/v1/extensions/config', async () => {
    return { config: extensionManager.getConfig() };
  });
}
