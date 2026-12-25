/**
 * SSO Routes — OIDC identity provider management and authorization flow.
 *
 * Public routes (no auth, `config: { access: 'public' }`):
 *   GET  /api/v1/auth/sso/providers       — list what users can sign in with
 *   GET  /api/v1/auth/sso/authorize/:id   — send the browser to the provider
 *   GET  /api/v1/auth/sso/callback/:id    — the provider sends it back here
 *   POST /api/v1/auth/sso/exchange        — swap the one-time code for tokens
 *
 * Provider management needs a login with the `auth` permission:
 *   POST/GET/PUT/DELETE /api/v1/auth/sso/providers/:id
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {
  SSO_DEFAULT_ROLES,
  SsoUnavailableError,
  type SsoManager,
} from '../security/sso-manager.js';
import type { SsoStorage } from '../security/sso-storage.js';
import { toErrorMessage, sendError } from '../utils/errors.js';
import type { SecureYeoman } from '../secureyeoman.js';
import { licenseGuard } from '../licensing/license-guard.js';
import { randomBytes } from 'node:crypto';

export interface SsoRoutesOptions {
  ssoManager: SsoManager;
  ssoStorage: SsoStorage;
  /** The address browsers reach this server at. The provider's callback is below it. */
  dashboardUrl: string;
  secureYeoman?: SecureYeoman;
}

/** Nothing here can check the signature of a SAML assertion, so none is asked for or taken. */
function samlNotAvailable(reply: FastifyReply) {
  return sendError(reply, 501, 'SAML sign-in is not available on this server; use OpenID Connect.');
}

/** What is wrong with the default role of a provider, if anything. */
function defaultRoleError(role: unknown): string | null {
  return role === undefined || (SSO_DEFAULT_ROLES as readonly unknown[]).includes(role)
    ? null
    : `defaultRole must be one of: ${SSO_DEFAULT_ROLES.join(', ')}`;
}

export function registerSsoRoutes(app: FastifyInstance, opts: SsoRoutesOptions): void {
  const { ssoManager, ssoStorage, dashboardUrl, secureYeoman } = opts;
  const ssoGuardOpts = licenseGuard('sso_saml', secureYeoman);

  /** The dashboard with one more query parameter. */
  const dashboardWith = (name: string, value: string): string => {
    const url = new URL(dashboardUrl);
    url.searchParams.set(name, value);
    return url.toString();
  };

  /**
   * Ties a sign-in to the browser that began it. Otherwise somebody could begin one as
   * themselves and send the last link of it to a victim, who would work in a foreign account.
   */
  const stateCookie = (state: string, maxAge: number): string =>
    `sso_${state}=1; Path=/api/v1/auth/sso; Max-Age=${maxAge}; HttpOnly; SameSite=Lax` +
    (dashboardUrl.startsWith('https:') ? '; Secure' : '');

  // ── Provider discovery (public) ──────────────────────────────────

  app.get('/api/v1/auth/sso/providers', { config: { access: 'public' } }, async () => {
    const providers = (await ssoStorage.listIdentityProviders(true)).filter(
      (p) => p.type === 'oidc'
    );
    // Only what a login page needs: anybody can ask. The rest is at /providers/:id.
    return {
      providers: providers.map(({ id, name, type }) => ({ id, name, type })),
      total: providers.length,
    };
  });

  // ── Authorization flow (public) ──────────────────────────────────

  app.get(
    '/api/v1/auth/sso/authorize/:providerId',
    { config: { access: 'public' } },
    async (
      request: FastifyRequest<{
        Params: { providerId: string };
        Querystring: { workspace?: string };
      }>,
      reply: FastifyReply
    ) => {
      const { providerId } = request.params;
      try {
        const provider = await ssoStorage.getIdentityProvider(providerId);
        if (provider?.type === 'saml') return samlNotAvailable(reply);

        // Never built from headers of the request, which anybody can set
        const redirectUri = new URL(
          `/api/v1/auth/sso/callback/${encodeURIComponent(providerId)}`,
          dashboardUrl
        ).toString();
        const url = await ssoManager.getAuthorizationUrl(
          providerId,
          redirectUri,
          request.query.workspace
        );
        const state = new URL(url).searchParams.get('state') ?? '';
        reply.header('Set-Cookie', stateCookie(state, 600));
        return await reply.redirect(url);
      } catch (err) {
        if (err instanceof SsoUnavailableError) return sendError(reply, 404, err.message);
        // Why the provider cannot be reached is for the log, not for everybody
        app.log.warn({ providerId, error: toErrorMessage(err) }, 'SSO sign-in could not start');
        return sendError(reply, 502, 'SSO is temporarily unavailable');
      }
    }
  );

  app.get(
    '/api/v1/auth/sso/callback/:providerId',
    // The provider sends the browser here: the single-use state, known to both, is the proof
    { config: { access: 'public' } },
    async (request: FastifyRequest<{ Params: { providerId: string } }>, reply: FastifyReply) => {
      try {
        const callback = new URL(request.url, dashboardUrl);
        const state = callback.searchParams.get('state') ?? '';
        if (!request.headers.cookie?.split(/; */).includes(`sso_${state}=1`)) {
          throw new Error('The sign-in was not begun in this browser');
        }
        reply.header('Set-Cookie', stateCookie(state, 0));
        const tokens = await ssoManager.handleCallback(request.params.providerId, callback);

        // No tokens in the address: a short-lived code that works once
        const authCode = randomBytes(32).toString('hex');
        await ssoStorage.createAuthCode(authCode, {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresIn: tokens.expiresIn,
        });
        return await reply.redirect(dashboardWith('sso_code', authCode));
      } catch (err) {
        app.log.warn({ error: toErrorMessage(err) }, 'SSO callback failed');
        return reply.redirect(dashboardWith('sso_error', 'sso_auth_failed'));
      }
    }
  );

  // ── Provider management (admin) ───────────────────────────────────

  app.post(
    '/api/v1/auth/sso/providers',
    ssoGuardOpts,
    async (
      request: FastifyRequest<{
        Body: {
          name: string;
          type: 'oidc' | 'saml';
          issuerUrl?: string;
          clientId?: string;
          clientSecret?: string;
          scopes?: string;
          autoProvision?: boolean;
          defaultRole?: string;
          enabled?: boolean;
          config?: Record<string, unknown>;
        };
      }>,
      reply: FastifyReply
    ) => {
      if (request.body.type === 'saml') return samlNotAvailable(reply);
      const roleError = defaultRoleError(request.body.defaultRole);
      if (roleError) return sendError(reply, 400, roleError);
      try {
        const provider = await ssoStorage.createIdentityProvider({
          name: request.body.name,
          type: request.body.type,
          issuerUrl: request.body.issuerUrl ?? null,
          clientId: request.body.clientId ?? null,
          clientSecret: request.body.clientSecret ?? null,
          scopes: request.body.scopes ?? 'openid email profile',
          metadataUrl: null,
          entityId: null,
          acsUrl: null,
          enabled: request.body.enabled ?? true,
          autoProvision: request.body.autoProvision ?? true,
          defaultRole: request.body.defaultRole ?? 'viewer',
          config: request.body.config ?? {},
        });
        return reply.code(201).send({ provider: { ...provider, clientSecret: undefined } });
      } catch (err) {
        return sendError(reply, 400, toErrorMessage(err));
      }
    }
  );

  app.get(
    '/api/v1/auth/sso/providers/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const provider = await ssoStorage.getIdentityProvider(request.params.id);
      if (!provider) return sendError(reply, 404, 'Provider not found');
      return { provider: { ...provider, clientSecret: undefined } };
    }
  );

  app.put(
    '/api/v1/auth/sso/providers/:id',
    ssoGuardOpts,
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: Record<string, unknown> }>,
      reply: FastifyReply
    ) => {
      if (request.body.type === 'saml') return samlNotAvailable(reply);
      const roleError = defaultRoleError(request.body.defaultRole);
      if (roleError) return sendError(reply, 400, roleError);
      try {
        const provider = await ssoStorage.updateIdentityProvider(request.params.id, request.body);
        if (!provider) return sendError(reply, 404, 'Provider not found');
        return { provider: { ...provider, clientSecret: undefined } };
      } catch (err) {
        return sendError(reply, 400, toErrorMessage(err));
      }
    }
  );

  app.delete(
    '/api/v1/auth/sso/providers/:id',
    ssoGuardOpts,
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      if (!(await ssoStorage.deleteIdentityProvider(request.params.id)))
        return sendError(reply, 404, 'Provider not found');
      return { message: 'Provider deleted' };
    }
  );

  // ── SAML SP metadata and ACS ──────────────────────────────────────
  app.get(
    '/api/v1/auth/sso/saml/:providerId/metadata',
    { config: { access: 'public' } },
    async (_request, reply) => samlNotAvailable(reply)
  );
  app.post(
    '/api/v1/auth/sso/saml/:providerId/acs',
    { config: { access: 'public' } },
    async (_request, reply) => samlNotAvailable(reply)
  );

  // ── Exchange SSO auth code for tokens (public) ─────────────────────
  app.post(
    '/api/v1/auth/sso/exchange',
    // The single-use code in the body is the credential
    { config: { access: 'public' } },
    async (request: FastifyRequest<{ Body: { code: string } }>, reply: FastifyReply) => {
      const code: unknown = request.body?.code;
      if (typeof code !== 'string' || !code) {
        return sendError(reply, 400, 'Authorization code is required');
      }
      const tokens = await ssoStorage.consumeAuthCode(code);
      if (!tokens) {
        return sendError(reply, 401, 'Invalid or expired authorization code');
      }
      return { ...tokens, tokenType: 'Bearer' };
    }
  );
}
