/**
 * Which routes can be used without a login.
 *
 * A route is public when its registration says `config: { access: 'public' }`, and in no other
 * way. A new one has to be entered here, with what checks its callers instead of the login.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { describe, it, expect, vi } from 'vitest';
import { createAuthHook, createRbacHook } from './auth-middleware.js';
import { registerAuthRoutes } from './auth-routes.js';
import { registerOAuthRoutes } from './oauth-routes.js';
import { registerSsoRoutes } from './sso-routes.js';
import { registerWebAuthnRoutes } from '../security/webauthn-routes.js';
import { registerBreakGlassRoutes } from '../security/break-glass-routes.js';
import { registerFederationRoutes } from '../federation/federation-routes.js';
import { registerIntegrationRoutes } from '../integrations/integration-routes.js';
import { registerCicdWebhookRoutes } from '../integrations/cicd/cicd-webhook-routes.js';
import { registerWebhookTimelineRoutes } from '../integrations/cicd/webhook-timeline-routes.js';
import { registerSoulRoutes } from '../soul/soul-routes.js';
import { AuthError } from '../security/auth.js';
import { RBAC } from '../security/rbac.js';

const SRC = join(import.meta.dirname, '..');

/** The files that may declare public routes. */
const DECLARE_PUBLIC = [
  'federation/federation-routes.ts', // the shared secret of the peer
  'gateway/auth-middleware.ts', // only says so in its comments
  'gateway/auth-routes.ts', // the password, the refresh token
  'gateway/oauth-routes.ts', // the single-use state and connection token
  'gateway/server.ts', // WebSockets: the token in the subprotocol
  'gateway/sso-routes.ts', // the single-use state and code
  'integrations/webhook-intake.ts', // the signature
  'security/break-glass-routes.ts', // the recovery key
  'security/webauthn-routes.ts', // the signature of the passkey
  'soul/soul-routes.ts', // pictures: an <img> cannot send a token
];

const PUBLIC = [
  'GET /api/v1/auth/oauth/:provider',
  'GET /api/v1/auth/oauth/:provider/callback',
  'GET /api/v1/auth/oauth/config',
  'GET /api/v1/auth/sso/authorize/:providerId',
  'GET /api/v1/auth/sso/callback/:providerId',
  'GET /api/v1/auth/sso/providers',
  'GET /api/v1/auth/sso/saml/:providerId/metadata',
  'GET /api/v1/federation/knowledge/search',
  'GET /api/v1/federation/marketplace',
  'GET /api/v1/federation/marketplace/:skillId',
  'GET /api/v1/soul/personalities/:id/avatar',
  'POST /api/v1/auth/break-glass',
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/oauth/claim',
  'POST /api/v1/auth/refresh',
  'POST /api/v1/auth/sso/exchange',
  'POST /api/v1/auth/sso/saml/:providerId/acs',
  'POST /api/v1/auth/webauthn/authenticate/options',
  'POST /api/v1/auth/webauthn/authenticate/verify',
  'POST /api/v1/webhooks/azure/:id',
  'POST /api/v1/webhooks/ci/:provider',
  'POST /api/v1/webhooks/custom/:id',
  'POST /api/v1/webhooks/github/:id',
  'POST /api/v1/webhooks/gitlab/:id',
  'POST /api/v1/webhooks/jira/:id',
];

/** A stand-in on which every method exists. */
const stub = (): any =>
  new Proxy(
    {},
    { get: (_target, name) => (name === 'then' ? undefined : vi.fn().mockReturnValue(null)) }
  );

async function gateway(): Promise<{ app: FastifyInstance; routes: string[] }> {
  const app = Fastify();
  const routes: string[] = [];
  app.addHook('onRoute', ({ method, url }) => {
    for (const m of [method].flat()) if (m !== 'HEAD') routes.push(`${m} ${url}`);
  });
  const authService = {
    validateToken: async () => {
      throw new AuthError('Invalid token', 401);
    },
  } as any;
  const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as any;
  const rbac = new RBAC();
  app.addHook('onRequest', createAuthHook({ authService, logger, rbac }));
  app.addHook('onRequest', createRbacHook({ rbac, auditChain: stub(), logger }));

  registerAuthRoutes(app, { authService, rbac, rateLimiter: stub() });
  registerOAuthRoutes(app, { authService, oauthService: stub(), baseUrl: 'http://localhost' });
  registerSsoRoutes(app, {
    ssoManager: stub(),
    ssoStorage: stub(),
    dashboardUrl: 'http://localhost',
  });
  registerWebAuthnRoutes(app, { webAuthnManager: stub(), authService });
  registerBreakGlassRoutes(app, { breakGlassManager: stub() } as any);
  registerFederationRoutes(app, { federationManager: stub(), federationStorage: stub() } as any);
  registerIntegrationRoutes(app, { integrationManager: stub(), integrationStorage: stub() });
  registerCicdWebhookRoutes(app);
  registerWebhookTimelineRoutes(app, { webhookEventStore: stub() });
  registerSoulRoutes(app, { soulManager: stub() } as any);
  await app.ready();
  return { app, routes };
}

describe('public routes', () => {
  it('are the ones listed here: every other route asks for a login', async () => {
    const { app, routes } = await gateway();
    const open: string[] = [];
    for (const route of routes) {
      const [method, url] = route.split(' ') as ['GET', string];
      const res = await app.inject({ method, url: url.replace(/:\w+/g, 'x') });
      const refused =
        res.statusCode === 401 && res.json().message === 'Missing authentication credentials';
      if (!refused) open.push(route);
    }
    expect(open.sort()).toEqual(PUBLIC);
    expect(routes.length).toBeGreaterThan(PUBLIC.length + 50);
  });

  it('are declared in these files only', () => {
    const files = (readdirSync(SRC, { recursive: true }) as string[])
      .map((file) => relative(SRC, join(SRC, file)))
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
      .filter((file) => readFileSync(join(SRC, file), 'utf8').includes("access: 'public'"));
    expect(files.sort()).toEqual(DECLARE_PUBLIC);
  });
});
