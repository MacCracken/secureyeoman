/**
 * Integration Routes — API endpoints for integration management.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { IntegrationManager } from './manager.js';
import type { IntegrationStorage } from './storage.js';
import type { IntegrationCreate, IntegrationUpdate, Platform } from '@secureyeoman/shared';
import type { WebhookIntegration } from './types.js';
import { WebhookDeliveryStorage } from './webhook-delivery-storage.js';
import { header, registerWebhook, type WebhookRoute } from './webhook-intake.js';
import type {
  WebhookTransformStorage,
  WebhookTransformCreate,
  WebhookTransformUpdate,
  WebhookTransformFilter,
} from './webhook-transform-storage.js';
import { WebhookTransformer } from './webhook-transformer.js';
import type {
  OutboundWebhookStorage,
  OutboundWebhookCreate,
  OutboundWebhookUpdate,
} from './outbound-webhook-storage.js';
import { toErrorMessage, sendError } from '../utils/errors.js';
import { getSecret } from '../config/loader.js';
import { parsePagination } from '../utils/pagination.js';
import { sanitizeForLogging, withoutSecret } from '../utils/crypto.js';
import { assertPublicUrl } from '../utils/ssrf-guard.js';
import { licenseGuard } from '../licensing/license-guard.js';
import type { SecureYeoman } from '../secureyeoman.js';

function maskIntegration<T extends { config?: Record<string, unknown> }>(integration: T): T {
  if (!integration.config) return integration;
  return {
    ...integration,
    config: sanitizeForLogging(integration.config) as Record<string, unknown>,
  };
}

/**
 * Put back the stored value wherever `sent` holds the mask that an answer showed in its place:
 * a client sends back what it read. Says whether there was one.
 */
function restoreMasked(
  sent: Record<string, unknown>,
  stored: Record<string, unknown>,
  masked: Record<string, unknown>
): boolean {
  let restored = false;
  for (const [key, value] of Object.entries(sent)) {
    if (value === '[REDACTED]' && masked[key] === value && stored[key] !== undefined) {
      sent[key] = stored[key];
      restored = true;
    } else if (isObject(value) && isObject(stored[key]) && isObject(masked[key])) {
      restored = restoreMasked(value, stored[key], masked[key]) || restored;
    }
  }
  return restored;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface WebhookReceiver extends WebhookIntegration {
  handleWebhook?(event: string, body: string, proof: string, delivery: string): Promise<void>;
  handleInbound?(body: Record<string, unknown>): Promise<void>;
}

interface InboundPlatform {
  path: string;
  platform: Platform;
  name: string;
  /** The key of the secret in the configuration of the integration. */
  secret: 'webhookSecret' | 'secret';
  /** The header with the signature or the token. */
  proof: string;
  event(request: FastifyRequest, payload: Record<string, unknown>): string;
  mayRepeat?: (payload: Record<string, unknown>) => boolean;
}

const INBOUND_PLATFORMS: InboundPlatform[] = [
  {
    path: 'github',
    platform: 'github',
    name: 'GitHub',
    secret: 'webhookSecret',
    proof: 'x-hub-signature-256',
    event: (request) => header(request, 'x-github-event') || 'unknown',
  },
  {
    path: 'gitlab',
    platform: 'gitlab',
    name: 'GitLab',
    secret: 'webhookSecret',
    proof: 'x-gitlab-token',
    event: (request) => header(request, 'x-gitlab-event') || 'unknown',
  },
  {
    path: 'jira',
    platform: 'jira',
    name: 'Jira',
    secret: 'webhookSecret',
    proof: 'x-webhook-secret',
    event: (_request, payload) => String(payload.webhookEvent ?? 'jira'),
  },
  {
    path: 'azure',
    platform: 'azure',
    name: 'Azure DevOps',
    secret: 'webhookSecret',
    proof: 'x-webhook-secret',
    event: (_request, payload) => String(payload.eventType ?? 'azure'),
  },
  {
    path: 'custom',
    platform: 'webhook',
    name: 'Webhook',
    secret: 'secret',
    proof: 'x-webhook-signature',
    event: (request) => header(request, 'x-webhook-event') || 'unknown',
    // A script may well send the same text every day. With an id it says which message it is.
    mayRepeat: (payload) => !payload.id,
  },
];

export interface IntegrationRoutesOptions {
  integrationManager: IntegrationManager;
  integrationStorage: IntegrationStorage;
  webhookTransformStorage?: WebhookTransformStorage;
  outboundWebhookStorage?: OutboundWebhookStorage;
  webhookDeliveries?: WebhookRoute['deliveries'];
  secureYeoman?: SecureYeoman;
}

export function registerIntegrationRoutes(
  app: FastifyInstance,
  opts: IntegrationRoutesOptions
): void {
  const {
    integrationManager,
    integrationStorage,
    webhookTransformStorage,
    outboundWebhookStorage,
    webhookDeliveries = new WebhookDeliveryStorage(),
    secureYeoman,
  } = opts;

  const featureGuardOpts = licenseGuard('custom_integrations', secureYeoman);
  const webhookTransformer = webhookTransformStorage
    ? new WebhookTransformer(webhookTransformStorage)
    : null;

  // ── Available Platforms ───────────────────────────────────

  app.get('/api/v1/integrations/platforms', async () => {
    return { platforms: integrationManager.getAvailablePlatforms() };
  });

  // ── List Integrations ────────────────────────────────────

  app.get(
    '/api/v1/integrations',
    async (request: FastifyRequest<{ Querystring: { platform?: string; enabled?: string } }>) => {
      const filter: { platform?: any; enabled?: boolean } = {};
      if (request.query.platform) filter.platform = request.query.platform;
      if (request.query.enabled !== undefined) filter.enabled = request.query.enabled === 'true';

      const integrations = await integrationManager.listIntegrations(filter);
      return {
        integrations: integrations.map(maskIntegration),
        total: integrations.length,
        running: integrationManager.getRunningCount(),
      };
    }
  );

  // ── Get Integration ──────────────────────────────────────

  app.get(
    '/api/v1/integrations/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const integration = await integrationManager.getIntegration(request.params.id);
      if (!integration) {
        return sendError(reply, 404, 'Integration not found');
      }
      return {
        integration: maskIntegration(integration),
        running: integrationManager.isRunning(request.params.id),
        healthy: integrationManager.isHealthy(request.params.id),
      };
    }
  );

  // ── Create Integration ───────────────────────────────────

  app.post(
    '/api/v1/integrations',
    featureGuardOpts,
    async (request: FastifyRequest<{ Body: IntegrationCreate }>, reply: FastifyReply) => {
      try {
        const integration = await integrationManager.createIntegration(request.body);
        return reply.code(201).send({ integration: maskIntegration(integration) });
      } catch (err) {
        return sendError(reply, 400, toErrorMessage(err));
      }
    }
  );

  // ── Update Integration ───────────────────────────────────

  app.put(
    '/api/v1/integrations/:id',
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: IntegrationUpdate }>,
      reply: FastifyReply
    ) => {
      try {
        const { config } = request.body;
        const stored = config && (await integrationManager.getIntegration(request.params.id));
        if (stored) {
          const before = stored.config ?? {};
          const masked = maskIntegration({ config: before }).config;
          // Whoever may edit an integration may not read its credentials, and could by
          // having them sent to a server of their own.
          if (
            restoreMasked(config, before, masked) &&
            Object.keys({ ...before, ...config }).some(
              (key) => /url$/i.test(key) && config[key] !== before[key]
            )
          ) {
            return sendError(
              reply,
              400,
              'Changing the address needs the credentials entered again'
            );
          }
        }
        const integration = await integrationManager.updateIntegration(
          request.params.id,
          request.body
        );
        if (!integration) {
          return sendError(reply, 404, 'Integration not found');
        }
        return { integration: maskIntegration(integration) };
      } catch (err) {
        return sendError(reply, 400, toErrorMessage(err));
      }
    }
  );

  // ── Delete Integration ───────────────────────────────────

  app.delete(
    '/api/v1/integrations/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const deleted = await integrationManager.deleteIntegration(request.params.id);
      if (!deleted) {
        return sendError(reply, 404, 'Integration not found');
      }
      return reply.code(204).send();
    }
  );

  // ── Test Connection ─────────────────────────────────────

  app.post(
    '/api/v1/integrations/:id/test',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      try {
        const adapter = integrationManager.getAdapter(request.params.id);
        if (!adapter) {
          // Integration not running — try to instantiate a fresh adapter to test
          const config = await integrationManager.getIntegration(request.params.id);
          if (!config) {
            return sendError(reply, 404, 'Integration not found');
          }
          return sendError(
            reply,
            400,
            'Integration is not running. Start it first or use the adapter-specific test.'
          );
        }

        if (!adapter.testConnection) {
          return reply.send({
            ok: true,
            message: `Adapter does not support test — but it is running and healthy: ${String(adapter.isHealthy())}`,
          });
        }

        const result = await adapter.testConnection();
        return reply.send(result);
      } catch (err) {
        return reply.send({ ok: false, message: toErrorMessage(err) });
      }
    }
  );

  // ── Reload ────────────────────────────────────────────────

  app.post(
    '/api/v1/integrations/:id/reload',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      try {
        await integrationManager.reloadIntegration(request.params.id);
        return { message: 'Integration reloaded' };
      } catch (err) {
        return sendError(reply, 400, toErrorMessage(err));
      }
    }
  );

  // ── Plugins ────────────────────────────────────────────────

  app.get('/api/v1/integrations/plugins', async () => {
    const plugins = integrationManager.getLoadedPlugins();
    return {
      plugins: plugins.map((p) => ({
        platform: p.platform,
        path: p.path,
        hasConfigSchema: p.configSchema !== undefined,
      })),
      total: plugins.length,
    };
  });

  app.post(
    '/api/v1/integrations/plugins/load',
    async (request: FastifyRequest<{ Body: { path: string } }>, reply: FastifyReply) => {
      if (!request.body?.path) {
        return sendError(reply, 400, 'Missing path in request body');
      }
      try {
        const plugin = await integrationManager.loadPlugin(request.body.path);
        return reply.code(201).send({
          plugin: {
            platform: plugin.platform,
            path: plugin.path,
            hasConfigSchema: plugin.configSchema !== undefined,
          },
        });
      } catch (err) {
        return sendError(reply, 400, toErrorMessage(err));
      }
    }
  );

  // ── Start / Stop ─────────────────────────────────────────

  app.post(
    '/api/v1/integrations/:id/start',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      try {
        await integrationManager.startIntegration(request.params.id);
        return { message: 'Integration started' };
      } catch (err) {
        return sendError(reply, 400, toErrorMessage(err));
      }
    }
  );

  app.post(
    '/api/v1/integrations/:id/stop',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      try {
        await integrationManager.stopIntegration(request.params.id);
        return { message: 'Integration stopped' };
      } catch (err) {
        return sendError(reply, 400, toErrorMessage(err));
      }
    }
  );

  // ── Messages ─────────────────────────────────────────────

  app.get(
    '/api/v1/integrations/:id/messages',
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Querystring: { limit?: string; offset?: string };
      }>
    ) => {
      const { limit, offset } = parsePagination(request.query, { maxLimit: 100, defaultLimit: 50 });
      const messages = await integrationStorage.listMessages(request.params.id, { limit, offset });
      return { messages };
    }
  );

  app.post(
    '/api/v1/integrations/:id/messages',
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: { chatId: string; text: string } }>,
      reply: FastifyReply
    ) => {
      const { chatId, text } = request.body ?? {};
      if (!chatId || typeof chatId !== 'string') {
        return sendError(reply, 400, 'chatId is required');
      }
      if (!text || typeof text !== 'string') {
        return sendError(reply, 400, 'text is required');
      }
      try {
        const platformMessageId = await integrationManager.sendMessage(
          request.params.id,
          chatId,
          text
        );
        return reply.code(201).send({ platformMessageId });
      } catch (err) {
        return sendError(reply, 400, toErrorMessage(err));
      }
    }
  );

  // ── Webhook Endpoints ─────────────────────────────────
  // Where the platforms deliver events to an integration. Each delivery is checked with the
  // secret of the integration by its adapter.

  const receiveEvents = (inbound: InboundPlatform): void => {
    const adapterOf = (request: FastifyRequest): WebhookReceiver | null =>
      integrationManager.getAdapter(
        (request.params as { id: string }).id
      ) as WebhookReceiver | null;

    registerWebhook(app, {
      url: `/api/v1/webhooks/${inbound.path}/:id`,
      deliveries: webhookDeliveries,
      mayRepeat: inbound.mayRepeat,
      verify: async (request, received) => {
        const { id } = request.params as { id: string };
        const integration = await integrationManager.getIntegration(id);
        if (integration?.platform !== inbound.platform) {
          return { status: 404, message: `${inbound.name} integration not found` };
        }
        if (!integration.config?.[inbound.secret]) {
          return {
            status: 503,
            message: `This ${inbound.name} integration has no webhook secret, so it accepts no events. Set "${inbound.secret}" in its configuration`,
          };
        }
        const adapter = adapterOf(request);
        if (!adapter) {
          return { status: 503, message: `${inbound.name} integration is not running` };
        }
        const proof = header(request, inbound.proof);
        return proof && adapter.verifyWebhook(received.toString('utf8'), proof)
          ? 'genuine'
          : { status: 401, message: `Missing or invalid ${inbound.name} webhook signature` };
      },
      handle: async (request, payload, received) => {
        const adapter = adapterOf(request)!;
        if (inbound.platform === 'webhook') {
          const { id } = request.params as { id: string };
          const event = header(request, 'x-webhook-event') || undefined;
          const patch = await webhookTransformer?.applyRules(payload, id, event);
          await adapter.handleInbound!({ ...payload, ...patch });
          return { received: true };
        }
        const event = inbound.event(request, payload);
        await adapter.handleWebhook!(
          event,
          received.toString('utf8'),
          header(request, inbound.proof),
          header(request, 'x-github-delivery')
        );
        return { received: true, event };
      },
    });
  };
  INBOUND_PLATFORMS.forEach(receiveEvents);

  // ── Webhook Transform Rules ───────────────────────────────
  // Only registered when webhookTransformStorage is provided.

  if (webhookTransformStorage) {
    app.get(
      '/api/v1/webhook-transforms',
      async (
        request: FastifyRequest<{
          Querystring: { integrationId?: string; enabled?: string };
        }>
      ) => {
        const filter: WebhookTransformFilter = {};
        if (request.query.integrationId !== undefined) {
          filter.integrationId = request.query.integrationId || null;
        }
        if (request.query.enabled !== undefined) {
          filter.enabled = request.query.enabled === 'true';
        }
        const rules = await webhookTransformStorage.listRules(filter);
        return { rules, total: rules.length };
      }
    );

    app.get(
      '/api/v1/webhook-transforms/:id',
      async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
        const rule = await webhookTransformStorage.getRule(request.params.id);
        if (!rule) return sendError(reply, 404, 'Transform rule not found');
        return { rule };
      }
    );

    app.post(
      '/api/v1/webhook-transforms',
      async (request: FastifyRequest<{ Body: WebhookTransformCreate }>, reply: FastifyReply) => {
        try {
          const rule = await webhookTransformStorage.createRule(request.body);
          return reply.code(201).send({ rule });
        } catch (err) {
          return sendError(reply, 400, toErrorMessage(err));
        }
      }
    );

    app.put(
      '/api/v1/webhook-transforms/:id',
      async (
        request: FastifyRequest<{ Params: { id: string }; Body: WebhookTransformUpdate }>,
        reply: FastifyReply
      ) => {
        const rule = await webhookTransformStorage.updateRule(request.params.id, request.body);
        if (!rule) return sendError(reply, 404, 'Transform rule not found');
        return { rule };
      }
    );

    app.delete(
      '/api/v1/webhook-transforms/:id',
      async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
        const deleted = await webhookTransformStorage.deleteRule(request.params.id);
        if (!deleted) return sendError(reply, 404, 'Transform rule not found');
        return reply.code(204).send();
      }
    );
  }

  // ── Outbound Webhooks ─────────────────────────────────────
  // Only registered when outboundWebhookStorage is provided.

  if (outboundWebhookStorage) {
    app.get(
      '/api/v1/outbound-webhooks',
      async (request: FastifyRequest<{ Querystring: { enabled?: string } }>) => {
        const filter: { enabled?: boolean } = {};
        if (request.query.enabled !== undefined) {
          filter.enabled = request.query.enabled === 'true';
        }
        const webhooks = await outboundWebhookStorage.listWebhooks(filter);
        return { webhooks: webhooks.map(withoutSecret), total: webhooks.length };
      }
    );

    app.get(
      '/api/v1/outbound-webhooks/:id',
      async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
        const webhook = await outboundWebhookStorage.getWebhook(request.params.id);
        if (!webhook) return sendError(reply, 404, 'Outbound webhook not found');
        return { webhook: withoutSecret(webhook) };
      }
    );

    app.post(
      '/api/v1/outbound-webhooks',
      async (request: FastifyRequest<{ Body: OutboundWebhookCreate }>, reply: FastifyReply) => {
        try {
          assertPublicUrl(request.body.url, 'Webhook URL');
          const webhook = await outboundWebhookStorage.createWebhook(request.body);
          return reply.code(201).send({ webhook: withoutSecret(webhook) });
        } catch (err) {
          return sendError(reply, 400, toErrorMessage(err));
        }
      }
    );

    app.put(
      '/api/v1/outbound-webhooks/:id',
      async (
        request: FastifyRequest<{ Params: { id: string }; Body: OutboundWebhookUpdate }>,
        reply: FastifyReply
      ) => {
        try {
          if (request.body.url) assertPublicUrl(request.body.url, 'Webhook URL');
        } catch (err) {
          return sendError(reply, 400, toErrorMessage(err));
        }
        const webhook = await outboundWebhookStorage.updateWebhook(request.params.id, request.body);
        if (!webhook) return sendError(reply, 404, 'Outbound webhook not found');
        return { webhook: withoutSecret(webhook) };
      }
    );

    app.delete(
      '/api/v1/outbound-webhooks/:id',
      async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
        const deleted = await outboundWebhookStorage.deleteWebhook(request.params.id);
        if (!deleted) return sendError(reply, 404, 'Outbound webhook not found');
        return reply.code(204).send();
      }
    );
  }

  // ─── AGNOSTIC Widget Proxy (Phase B) ───────────────────────────

  app.get('/api/v1/integrations/agnostic/widget', async (_request, reply: FastifyReply) => {
    const agnosticUrl = process.env.AGNOSTIC_URL;
    if (!agnosticUrl) {
      return sendError(reply, 503, 'AGNOSTIC_URL not configured');
    }

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const apiKey = getSecret('AGNOSTIC_API_KEY');
      if (apiKey) headers['X-API-Key'] = apiKey;

      const res = await fetch(`${agnosticUrl}/api/dashboard/widget`, {
        headers,
        signal: AbortSignal.timeout(10_000),
      });

      if (!res.ok) {
        return sendError(reply, res.status, `AGNOSTIC widget returned ${res.status}`);
      }

      const data = await res.json();
      return data;
    } catch (err) {
      return sendError(reply, 502, `AGNOSTIC unreachable: ${toErrorMessage(err)}`);
    }
  });
}
