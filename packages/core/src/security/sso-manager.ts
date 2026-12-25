/**
 * SSO Manager — OIDC authorization flow, user provisioning, and token issuance.
 *
 * Uses openid-client for OIDC discovery, PKCE, and token exchange.
 * Supports Okta, Azure AD, Auth0, and any standards-compliant OIDC provider.
 */

import { randomBytes } from 'node:crypto';
import type { SecureLogger } from '../logging/logger.js';
import type { AuthService } from './auth.js';
import type { SsoStorage, IdentityProvider } from './sso-storage.js';
import type { LoginResult } from './auth.js';
import type { Role } from '@secureyeoman/shared';
import type { ClientAuth, Configuration } from 'openid-client';
import { SamlAdapter } from './saml-adapter.js';

// openid-client is a lazy import so it doesn't break startup without the dep
let oidcClient: typeof import('openid-client') | null = null;
async function getOidcClient(): Promise<typeof import('openid-client')> {
  if (!oidcClient) {
    oidcClient = await import('openid-client');
  }
  return oidcClient;
}

/** Basic authentication, the default of the standard, unless the provider takes only the other. */
async function clientAuth(secret: string | null): Promise<ClientAuth> {
  const oidc = await getOidcClient();
  if (!secret) return oidc.None();
  const basic = oidc.ClientSecretBasic(secret);
  const post = oidc.ClientSecretPost(secret);
  return (as, client, body, headers) => {
    const methods = as.token_endpoint_auth_methods_supported;
    const usePost =
      methods?.includes('client_secret_post') && !methods.includes('client_secret_basic');
    (usePost ? post : basic)(as, client, body, headers);
  };
}

/**
 * The roles a provider may give to everyone who signs in through it. Never `admin`: one setting
 * must not hand the server to all users of an identity provider.
 */
export const SSO_DEFAULT_ROLES: readonly Role[] = ['viewer', 'operator', 'auditor', 'service'];

/** How long the discovery document of a provider is used without asking again. */
const DISCOVERY_TTL_MS = 60 * 60 * 1000;

/** A sign-in that cannot start, for a reason the user may know. */
export class SsoUnavailableError extends Error {}

/** What the identity provider says about the user. */
interface SsoIdentity {
  subject: string;
  email: string;
  /** Whether the provider vouches that the address is the user's. */
  emailVerified: boolean;
  displayName: string;
}

export interface SsoManagerDeps {
  storage: SsoStorage;
  authService: AuthService;
  logger: SecureLogger;
}

export class SsoManager {
  private readonly storage: SsoStorage;
  private readonly authService: AuthService;
  private readonly logger: SecureLogger;
  private _samlAdapters = new Map<string, SamlAdapter>();
  private readonly discovered = new Map<
    string,
    { config: Configuration; updatedAt: number; expiresAt: number }
  >();

  constructor(deps: SsoManagerDeps) {
    this.storage = deps.storage;
    this.authService = deps.authService;
    this.logger = deps.logger;
  }

  // ── Public API ───────────────────────────────────────────────────

  /**
   * Generate an OIDC authorization URL (with PKCE).
   * Saves state + code_verifier to DB before returning.
   */
  async getAuthorizationUrl(
    providerId: string,
    redirectUri: string,
    workspaceId?: string
  ): Promise<string> {
    const provider = await this.storage.getIdentityProvider(providerId);
    if (!provider) throw new SsoUnavailableError(`Identity provider not found: ${providerId}`);
    if (!provider.enabled)
      throw new SsoUnavailableError(`Identity provider is disabled: ${providerId}`);

    if (provider.type === 'saml') {
      const state = randomBytes(32).toString('hex');
      await this.storage.createSsoState({
        state,
        providerId,
        redirectUri,
        codeVerifier: null,
        nonce: null,
        workspaceId: workspaceId ?? null,
        expiresAt: Date.now() + 10 * 60 * 1000,
      });
      const adapter = this.getSamlAdapter(provider);
      return adapter.getAuthorizeUrl(state);
    }

    // OIDC flow
    const oidc = await getOidcClient();
    const issuer = await this.discover(provider);

    const state = randomBytes(32).toString('hex');
    const nonce = oidc.randomNonce();
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);

    await this.storage.createSsoState({
      state,
      providerId,
      redirectUri,
      codeVerifier,
      nonce,
      workspaceId: workspaceId ?? null,
      expiresAt: Date.now() + 10 * 60 * 1000, // 10 minutes
    });

    const url = oidc.buildAuthorizationUrl(issuer, {
      client_id: provider.clientId!,
      redirect_uri: redirectUri,
      scope: provider.scopes,
      response_type: 'code',
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    return url.toString();
  }

  /**
   * Handle the OIDC callback: exchange the code, check the ID token (signature, issuer,
   * audience, expiry and nonce), find or make the user, issue tokens.
   */
  async handleCallback(providerId: string, callbackUrl: URL): Promise<LoginResult> {
    const state = callbackUrl.searchParams.get('state');
    if (!state) throw new Error('Missing state parameter in callback');

    const storedState = await this.storage.getSsoState(state);
    if (!storedState) throw new Error('Invalid or expired SSO state');

    // Consume state immediately — must happen before any further checks so the
    // one-time token is invalidated even if subsequent validation fails (e.g.
    // provider mismatch), preventing replay attempts with different provider IDs.
    await this.storage.deleteSsoState(state);

    if (storedState.providerId !== providerId) throw new Error('Provider mismatch');

    const provider = await this.storage.getIdentityProvider(providerId);
    if (!provider) throw new Error(`Identity provider not found: ${providerId}`);
    if (!provider.enabled) throw new Error(`Identity provider is disabled: ${providerId}`);

    const oidc = await getOidcClient();
    const issuer = await this.discover(provider);

    // The address the provider was given at the start, not the one the request seems to have
    // behind a proxy: the provider compares the two.
    const currentUrl = new URL(storedState.redirectUri);
    currentUrl.search = callbackUrl.search;

    const tokens = await oidc.authorizationCodeGrant(issuer, currentUrl, {
      pkceCodeVerifier: storedState.codeVerifier ?? undefined,
      expectedState: state,
      expectedNonce: storedState.nonce ?? undefined,
      idTokenExpected: true,
    });

    const claims = tokens.claims();
    if (!claims) throw new Error('No claims in ID token');

    const externalSubject = claims.sub;
    const email = typeof claims.email === 'string' ? claims.email : '';
    const localUser = await this.provisionUser(provider, {
      subject: externalSubject,
      email,
      // Some providers send it as a string.
      emailVerified: claims.email_verified === true || claims.email_verified === 'true',
      displayName: typeof claims.name === 'string' ? claims.name : email || externalSubject,
    });

    const result = await this.authService.createUserSession(
      localUser.userId,
      localUser.role,
      'oidc'
    );

    this.logger.info(
      {
        providerId,
        externalSubject,
        userId: localUser.userId,
      },
      'SSO login successful'
    );

    return result;
  }

  // ── Private helpers ──────────────────────────────────────────────

  /** The provider's endpoints and keys, with how this server authenticates to it. */
  private async discover(provider: IdentityProvider): Promise<Configuration> {
    const known = this.discovered.get(provider.id);
    if (known?.updatedAt === provider.updatedAt && known.expiresAt > Date.now()) {
      return known.config;
    }

    const oidc = await getOidcClient();
    const server = new URL(provider.issuerUrl!);
    // Without this the library trusts the ID token because of the TLS connection it came over.
    const execute = [oidc.enableNonRepudiationChecks];
    if (server.protocol === 'http:') {
      this.logger.warn(
        { providerId: provider.id },
        'The identity provider is reached without TLS: use an https issuer URL'
      );
      execute.push(oidc.allowInsecureRequests);
    }
    const config = await oidc.discovery(
      server,
      provider.clientId!,
      undefined,
      await clientAuth(provider.clientSecret),
      { execute }
    );
    this.discovered.set(provider.id, {
      config,
      updatedAt: provider.updatedAt,
      expiresAt: Date.now() + DISCOVERY_TTL_MS,
    });
    return config;
  }

  private async provisionUser(
    provider: IdentityProvider,
    identity: SsoIdentity
  ): Promise<{ userId: string; role: Role }> {
    const { subject, email, emailVerified, displayName } = identity;
    let role = provider.defaultRole as Role;
    if (!SSO_DEFAULT_ROLES.includes(role)) {
      this.logger.warn(
        { providerId: provider.id, defaultRole: role },
        'The default role of the identity provider is not allowed: using viewer'
      );
      role = 'viewer';
    }

    // Check for existing mapping, unless its user has been deleted
    const existing = await this.storage.getMappingByExternalSubject(provider.id, subject);
    if (existing && (await this.authService.getUserById(existing.localUserId))) {
      await this.storage.updateMappingLastLogin(existing.id);
      return { userId: existing.localUserId, role };
    }

    // Check for existing user by email. Only an address that the provider vouches for: with
    // any other one, whoever can type it into their profile there would get the account.
    const address = emailVerified && email ? email : null;
    let user = address ? await this.authService.getUserByEmail(address) : null;
    if (user?.id === 'admin') {
      throw new Error('The administrator signs in with the password');
    }

    if (!user) {
      if (!provider.autoProvision) {
        throw new Error('User not found and auto-provisioning is disabled');
      }
      user = await this.authService.createUser({
        email: address ?? `${randomBytes(12).toString('hex')}@sso.invalid`,
        displayName,
        isAdmin: false,
      });
    }

    // Create the IDP mapping
    await this.storage.createIdentityMapping({
      idpId: provider.id,
      localUserId: user.id,
      externalSubject: subject,
      attributes: { email, displayName },
    });

    return { userId: user.id, role };
  }

  // ── SAML helpers ─────────────────────────────────────────────────
  //
  // Not reachable: the routes answer 501, because the package that checks the signature of an
  // assertion (node-saml) is not a dependency.

  async handleSamlCallback(
    providerId: string,
    body: Record<string, string>
  ): Promise<{ result: LoginResult; redirectUri: string }> {
    const state = body.RelayState;
    if (!state) throw new Error('Missing RelayState in SAML callback');

    const storedState = await this.storage.getSsoState(state);
    if (!storedState) throw new Error('Invalid or expired SSO state');
    await this.storage.deleteSsoState(state);

    if (storedState.providerId !== providerId) throw new Error('Provider mismatch');

    const provider = await this.storage.getIdentityProvider(providerId);
    if (!provider) throw new Error(`Identity provider not found: ${providerId}`);

    const adapter = this.getSamlAdapter(provider);
    const callback = await adapter.validateCallback(body);

    const localUser = await this.provisionUser(provider, {
      subject: callback.nameId,
      email: callback.attributes.email?.[0] ?? callback.nameId,
      emailVerified: false,
      displayName: callback.attributes.displayName?.[0] ?? callback.nameId,
    });

    const result = await this.authService.createUserSession(
      localUser.userId,
      (callback.role as Role | undefined) ?? localUser.role,
      'saml'
    );

    this.logger.info(
      {
        providerId,
        nameId: callback.nameId,
        userId: localUser.userId,
      },
      'SAML login successful'
    );

    return { result, redirectUri: storedState.redirectUri };
  }

  private getSamlAdapter(provider: IdentityProvider): SamlAdapter {
    let adapter = this._samlAdapters.get(provider.id);
    if (!adapter) {
      adapter = new SamlAdapter(provider);
      this._samlAdapters.set(provider.id, adapter);
    }
    return adapter;
  }

  invalidateSamlAdapter(providerId: string): void {
    this._samlAdapters.delete(providerId);
  }
}
