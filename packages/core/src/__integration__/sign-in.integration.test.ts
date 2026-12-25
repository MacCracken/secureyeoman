/**
 * Integration Test: the ways to sign in besides the password, and what the account may do then.
 *
 * The routes, hooks and storages of the gateway against a real database; the identity provider
 * and Google are stand-ins.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  createTestGateway,
  createTestStack,
  loginAndGetToken,
  noopLogger,
  setupTestDb,
  teardownTestDb,
  truncateAllTables,
  type TestStack,
} from './helpers.js';
import { Passkey } from './authenticator.js';
import { IdentityProvider } from './identity-provider.js';
import { SsoManager } from '../security/sso-manager.js';
import { SsoStorage } from '../security/sso-storage.js';
import { registerSsoRoutes } from '../gateway/sso-routes.js';
import { WebAuthnManager } from '../security/webauthn.js';
import { WebAuthnStorage } from '../security/webauthn-storage.js';
import { registerWebAuthnRoutes } from '../security/webauthn-routes.js';
import { OAuthService, registerOAuthRoutes } from '../gateway/oauth-routes.js';
import { OAuthStateStorage } from '../gateway/oauth-state-storage.js';
import { OAuthTokenService } from '../gateway/oauth-token-service.js';
import { OAuthTokenStorage } from '../gateway/oauth-token-storage.js';
import { registerGoogleWorkspaceRoutes } from '../integrations/google-workspace-routes.js';
import { WebhookDeliveryStorage } from '../integrations/webhook-delivery-storage.js';

const ADDRESS = 'http://sy.test:18789';

describe('signing in', () => {
  const idp = new IdentityProvider();
  let stack: TestStack;
  let app: FastifyInstance;
  let admin: string;

  beforeAll(async () => {
    await setupTestDb();
    await idp.start();
  });

  afterAll(async () => {
    idp.stop();
    await teardownTestDb();
  });

  beforeEach(async () => {
    await truncateAllTables();
    vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'test-client');
    vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', 'test-client-secret');
    idp.user = { sub: 'u-1', email: 'ada@example.com', email_verified: true, name: 'Ada' };
    idp.forgedClaims = {};
    idp.forgedKey = false;

    stack = await createTestStack();
    await stack.auditChain.initialize();
    const { authService } = stack;
    const ssoStorage = new SsoStorage();
    const oauthService = new OAuthService({}, new OAuthStateStorage());
    const oauthTokenService = new OAuthTokenService({
      storage: new OAuthTokenStorage(),
      logger: noopLogger(),
      credentials: (provider) => oauthService.getCredentials(provider),
    });
    app = await createTestGateway(stack, (gateway) => {
      registerSsoRoutes(gateway, {
        ssoManager: new SsoManager({ storage: ssoStorage, authService, logger: noopLogger() }),
        ssoStorage,
        dashboardUrl: ADDRESS,
      });
      registerWebAuthnRoutes(gateway, {
        webAuthnManager: new WebAuthnManager({
          storage: new WebAuthnStorage(),
          rpName: 'SecureYeoman',
          rpId: 'sy.test',
          origin: ADDRESS,
        }),
        authService,
      });
      registerOAuthRoutes(gateway, {
        authService,
        oauthService,
        baseUrl: ADDRESS,
        oauthTokenService,
      });
      registerGoogleWorkspaceRoutes(gateway, { oauthTokenService });
    });
    admin = (await loginAndGetToken(app)).accessToken;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await app.close();
    stack.cleanup();
  });

  const call = async (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    body?: object,
    token?: string
  ) => {
    const res = await app.inject({
      method,
      url,
      ...(body && { payload: body }),
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    return { status: res.statusCode, body: res.json() };
  };

  // ── Single sign-on ───────────────────────────────────────────────

  describe('with an OpenID Connect provider', () => {
    let providerId: string;

    const configure = async (settings: object = {}) => {
      const { status, body } = await call(
        'POST',
        '/api/v1/auth/sso/providers',
        {
          name: 'Example',
          type: 'oidc',
          issuerUrl: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
          ...settings,
        },
        admin
      );
      expect(status, JSON.stringify(body)).toBe(201);
      providerId = body.provider.id;
    };

    /** The browser follows the link of the login page and comes back from the provider. */
    const begin = async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/auth/sso/authorize/${providerId}`,
      });
      expect(res.statusCode).toBe(302);
      const back = idp.approve(res.headers.location!);
      expect(back.origin).toBe(ADDRESS);
      return { back, cookie: String(res.headers['set-cookie']).split(';')[0]! };
    };

    const finish = async (back: URL, cookie?: string) => {
      const res = await app.inject({
        method: 'GET',
        url: back.pathname + back.search,
        headers: cookie ? { cookie } : {},
      });
      expect(res.statusCode).toBe(302);
      return new URL(res.headers.location!).searchParams;
    };

    const signIn = async () => {
      const { back, cookie } = await begin();
      const code = (await finish(back, cookie)).get('sso_code');
      if (!code) return null;
      const { status, body } = await call('POST', '/api/v1/auth/sso/exchange', { code });
      expect(status).toBe(200);
      return body as { accessToken: string; refreshToken: string };
    };

    const users = () => stack.authService.listUsers();

    it('makes an account that may read and not write', async () => {
      await configure();
      const session = (await signIn())!;
      expect((await call('GET', '/api/v1/metrics', undefined, session.accessToken)).status).toBe(
        200
      );
      expect(
        (
          await call(
            'POST',
            '/api/v1/auth/roles',
            { name: 'x', permissions: [] },
            session.accessToken
          )
        ).status
      ).toBe(403);
      expect(await users()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ email: 'ada@example.com', displayName: 'Ada', isAdmin: false }),
        ])
      );

      // The same user again, and the session is renewed without the provider
      const count = (await users()).length;
      expect(await signIn()).not.toBeNull();
      expect(await users()).toHaveLength(count);
      const { refreshToken } = session;
      expect((await call('POST', '/api/v1/auth/refresh', { refreshToken })).status).toBe(200);
    });

    it('gives the role that an administrator has assigned to the user', async () => {
      await configure();
      await signIn();
      const { id: userId } = (await users()).find((user) => user.email === 'ada@example.com')!;
      const assigned = await call(
        'POST',
        '/api/v1/auth/assignments',
        { userId, roleId: 'role_auditor' },
        admin
      );
      expect(assigned.status, JSON.stringify(assigned.body)).toBeLessThan(300);
      const { accessToken } = (await signIn())!;
      expect((await call('GET', '/api/v1/audit', undefined, accessToken)).status).toBe(200);
    });

    it('refuses a forged ID token', async () => {
      await configure();
      idp.forgedKey = true;
      expect(await signIn()).toBeNull();
      idp.forgedKey = false;
      idp.forgedClaims = { nonce: 'of another sign-in' };
      expect(await signIn()).toBeNull();
      expect((await users()).some((user) => user.email === 'ada@example.com')).toBe(false);
    });

    it('refuses a callback without the browser, the state or the code of the sign-in', async () => {
      await configure();
      const failed = (search: URLSearchParams) => {
        expect(search.get('sso_code')).toBeNull();
        expect(search.get('sso_error')).toBe('sso_auth_failed');
      };
      const { back, cookie } = await begin();
      // Somebody else opens the link
      failed(await finish(back));

      const otherState = new URL(back);
      otherState.searchParams.set('state', 'f'.repeat(64));
      failed(await finish(otherState, `sso_${'f'.repeat(64)}=1`));

      // PKCE: a code that was stolen from another sign-in
      const other = await begin();
      const stolen = new URL(back);
      stolen.searchParams.set('code', other.back.searchParams.get('code')!);
      failed(await finish(stolen, cookie));

      // Each state works once, also when it failed
      failed(await finish(back, cookie));
      expect((await finish(other.back, other.cookie)).get('sso_error')).toBe('sso_auth_failed');
    });

    it('works each code of the exchange once', async () => {
      await configure();
      const { back, cookie } = await begin();
      const code = (await finish(back, cookie)).get('sso_code');
      expect((await call('POST', '/api/v1/auth/sso/exchange', { code })).status).toBe(200);
      expect((await call('POST', '/api/v1/auth/sso/exchange', { code })).status).toBe(401);
    });

    it('takes over no account by an address the provider does not vouch for', async () => {
      await configure();
      const ada = await stack.authService.createUser({
        email: 'ada@example.com',
        displayName: 'Ada at home',
        isAdmin: false,
      });
      idp.user = { ...idp.user, email_verified: false };
      const { accessToken } = (await signIn())!;
      expect((await stack.authService.validateToken(accessToken)).userId).not.toBe(ada.id);

      idp.user = { sub: 'u-2', email: 'ada@example.com', email_verified: true };
      const verified = (await signIn())!;
      expect((await stack.authService.validateToken(verified.accessToken)).userId).toBe(ada.id);
    });

    it('lets nobody in who has no account, when none is to be made', async () => {
      await configure({ autoProvision: false });
      expect(await signIn()).toBeNull();
    });

    it('cannot be set to make administrators', async () => {
      const { status } = await call(
        'POST',
        '/api/v1/auth/sso/providers',
        { name: 'x', type: 'oidc', issuerUrl: idp.issuer, clientId: 'x', defaultRole: 'admin' },
        admin
      );
      expect(status).toBe(400);
    });

    it('shows its providers to everybody, but nothing secret, and lets only a login change them', async () => {
      await configure();
      const { body } = await call('GET', '/api/v1/auth/sso/providers');
      expect(body.providers).toEqual([{ id: providerId, name: 'Example', type: 'oidc' }]);
      const url = `/api/v1/auth/sso/providers/${providerId}`;
      expect((await call('GET', url)).status).toBe(401);
      expect((await call('DELETE', url)).status).toBe(401);
      expect((await call('POST', '/api/v1/auth/sso/providers', { name: 'x' })).status).toBe(401);
    });
  });

  // ── Passkeys ─────────────────────────────────────────────────────

  describe.each(['ES256', 'RS256'] as const)('with a passkey (%s)', (alg) => {
    const page = { origin: ADDRESS };
    const base = '/api/v1/auth/webauthn';

    it('gives a session to the user who registered it', async () => {
      const passkey = new Passkey(alg);
      expect((await call('POST', `${base}/register/options`, {})).status).toBe(401);

      const { body: creation } = await call('POST', `${base}/register/options`, {}, admin);
      const registration = passkey.register(creation, page);
      expect((await call('POST', `${base}/register/verify`, registration)).status).toBe(401);
      expect((await call('POST', `${base}/register/verify`, registration, admin)).status).toBe(201);

      const { body: request } = await call('POST', `${base}/authenticate/options`, {});
      const assertion = passkey.signIn(request, page);
      const { status, body } = await call('POST', `${base}/authenticate/verify`, assertion);
      expect(status, JSON.stringify(body)).toBe(200);
      expect((await call('GET', '/api/v1/audit', undefined, body.accessToken)).status).toBe(200);
      const { refreshToken } = body;
      expect((await call('POST', '/api/v1/auth/refresh', { refreshToken })).status).toBe(200);

      // Seen by somebody and sent once more
      expect((await call('POST', `${base}/authenticate/verify`, assertion)).status).toBe(401);
    });

    it('refuses another key, another page and a key without the user', async () => {
      const passkey = new Passkey(alg);
      const { body: creation } = await call('POST', `${base}/register/options`, {}, admin);
      await call('POST', `${base}/register/verify`, passkey.register(creation, page), admin);
      const stranger = Object.assign(new Passkey(alg), { id: passkey.id });

      for (const [key, answer] of [
        [stranger, page],
        [passkey, { origin: 'http://sy-login.test' }],
        [passkey, { origin: 'http://sy-login.test', rpId: 'sy.test' }],
        [passkey, { ...page, verified: false }],
      ] as const) {
        const { body: request } = await call('POST', `${base}/authenticate/options`, {});
        const { status, body } = await call(
          'POST',
          `${base}/authenticate/verify`,
          key.signIn(request, answer)
        );
        expect(status).toBe(401);
        expect(body).not.toHaveProperty('accessToken');
      }
    });
  });

  // ── Google accounts ──────────────────────────────────────────────

  describe('connecting Google Calendar and Google Drive', () => {
    const google = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://oauth2.googleapis.com/token') {
        const form = init!.body as URLSearchParams;
        expect(form.get('client_id')).toBe('test-client');
        expect(form.get('code_verifier')).toBeTruthy();
        return Response.json({ access_token: 'at-1', refresh_token: 'rt-1' });
      }
      if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') {
        return Response.json({ id: '7', email: 'ada@example.com', name: 'Ada' });
      }
      if (url.startsWith('https://www.googleapis.com/drive/v3/files')) {
        expect(new Headers(init!.headers).get('authorization')).toBe('Bearer at-1');
        return Response.json({ files: [{ id: 'f-1' }] });
      }
      if (url.startsWith('https://oauth2.googleapis.com/revoke')) return Response.json({});
      throw new Error(`Unexpected request to ${url}`);
    });

    const connect = async (provider: string) => {
      vi.stubGlobal('fetch', google);
      const start = await app.inject({ method: 'GET', url: `/api/v1/auth/oauth/${provider}` });
      const state = new URL(start.headers.location!).searchParams.get('state')!;
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/auth/oauth/${provider}/callback?code=c&state=${state}`,
      });
      return new URL(res.headers.location!, ADDRESS);
    };

    it.each([
      ['googlecalendar', '/connections/calendar'],
      ['googledrive', '/connections/drive'],
    ])('stores the token of %s, and disconnecting removes it', async (provider, page) => {
      const back = await connect(provider);
      expect(back.pathname + back.search).toContain(`${page}?connected=true`);
      const tokens = async () =>
        (await call('GET', '/api/v1/auth/oauth/tokens', undefined, admin)).body.tokens;
      expect(await tokens()).toEqual([
        expect.objectContaining({ provider, email: 'ada@example.com' }),
      ]);

      const disconnect = () => call('POST', '/api/v1/auth/oauth/disconnect', { provider }, admin);
      expect((await disconnect()).status).toBe(200);
      expect(await tokens()).toEqual([]);
      expect((await disconnect()).status).toBe(404);
    });

    it('lists the files of an account that was connected for Drive', async () => {
      const files = () => call('GET', '/api/v1/integrations/gdrive/files', undefined, admin);
      expect((await files()).status).toBe(404);
      await connect('googledrive');
      const { status, body } = await files();
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body.files).toEqual([{ id: 'f-1' }]);
    });
  });

  // ── Roles ────────────────────────────────────────────────────────

  it('keeps the built-in roles as they are, and takes permissions as both clients send them', async () => {
    const roles = '/api/v1/auth/roles';
    const grab = [{ resource: 'execution', actions: ['read', 'write'] }];
    for (const name of ['Viewer', 'viewer', 'SERVICE']) {
      const { status } = await call('POST', roles, { name, permissions: grab }, admin);
      expect(status, name).toBe(403);
    }
    for (const id of ['role_viewer', 'role_service']) {
      expect((await call('PUT', `${roles}/${id}`, { permissions: grab }, admin)).status).toBe(403);
      expect((await call('DELETE', `${roles}/${id}`, undefined, admin)).status).toBe(403);
    }

    // The dashboard sends pairs, the command line lists
    const pairs = [
      { resource: 'audit', action: 'read' },
      { resource: 'audit', action: 'verify' },
    ];
    const lists = [{ resource: 'audit', actions: ['read', 'verify'] }];
    for (const [name, permissions] of [
      ['from-the-dashboard', pairs],
      ['from-the-cli', lists],
    ] as const) {
      const { status, body } = await call('POST', roles, { name, permissions }, admin);
      expect(status, JSON.stringify(body)).toBe(201);
      expect(body.role.permissions).toEqual(pairs);
    }
  });

  // ── Webhooks ─────────────────────────────────────────────────────

  it('knows a webhook delivery that was taken in, also after a restart', async () => {
    expect(await new WebhookDeliveryStorage().claim('d-1')).toBe(true);
    expect(await new WebhookDeliveryStorage().claim('d-1')).toBe(false);
    await new WebhookDeliveryStorage().release('d-1');
    expect(await new WebhookDeliveryStorage().claim('d-1')).toBe(true);
  });
});
