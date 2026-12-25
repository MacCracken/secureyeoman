/**
 * An OpenID Connect provider on localhost, as strict as a real one: it checks the client, the
 * redirect address and PKCE, and works each code once.
 */

import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;

export class IdentityProvider {
  readonly clientId = 'secureyeoman';
  readonly clientSecret = 'the secret: of the client';
  issuer = '';
  /** Who signs in at the provider. */
  user: JWTPayload = {};
  /** What a forged ID token says instead. */
  forgedClaims: JWTPayload = {};
  /** Sign with a key that the provider does not publish. */
  forgedKey = false;

  private server!: Server;
  private keys!: KeyPair;
  private otherKeys!: KeyPair;
  private readonly codes = new Map<string, URLSearchParams>();

  async start(): Promise<void> {
    this.keys = await generateKeyPair('RS256');
    this.otherKeys = await generateKeyPair('RS256');
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString());
        void this.answer(req.url!, req.headers.authorization, form).then(({ status, body }) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(body));
        });
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): void {
    this.server.close();
  }

  /** The user signs in at the provider. Returns where the provider sends the browser. */
  approve(authorizeUrl: string): URL {
    const url = new URL(authorizeUrl);
    if (url.origin !== this.issuer) throw new Error(`Not this provider: ${authorizeUrl}`);
    const code = randomBytes(16).toString('hex');
    this.codes.set(code, url.searchParams);
    const back = new URL(url.searchParams.get('redirect_uri')!);
    back.searchParams.set('code', code);
    back.searchParams.set('state', url.searchParams.get('state')!);
    return back;
  }

  private async answer(path: string, authorization: string | undefined, form: URLSearchParams) {
    if (path === '/.well-known/openid-configuration') {
      return {
        status: 200,
        body: {
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          jwks_uri: `${this.issuer}/jwks`,
          id_token_signing_alg_values_supported: ['RS256'],
        },
      };
    }
    if (path === '/jwks') {
      const jwk = await exportJWK(this.keys.publicKey);
      return { status: 200, body: { keys: [{ ...jwk, kid: 'k1', alg: 'RS256', use: 'sig' }] } };
    }

    const code = form.get('code') ?? '';
    const asked = this.codes.get(code);
    this.codes.delete(code);
    const basic = [this.clientId, this.clientSecret]
      .map((part) => new URLSearchParams({ x: part }).toString().slice(2))
      .join(':');
    const challenge = createHash('sha256')
      .update(form.get('code_verifier') ?? '')
      .digest('base64url');
    if (
      path !== '/token' ||
      !asked ||
      authorization !== `Basic ${Buffer.from(basic).toString('base64')}` ||
      form.get('redirect_uri') !== asked.get('redirect_uri') ||
      asked.get('code_challenge') !== challenge
    ) {
      return { status: 400, body: { error: 'invalid_grant' } };
    }
    const idToken = await new SignJWT({
      nonce: asked.get('nonce'),
      ...this.user,
      ...this.forgedClaims,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(this.issuer)
      .setAudience(this.clientId)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign((this.forgedKey ? this.otherKeys : this.keys).privateKey);
    return {
      status: 200,
      body: { access_token: 'at', token_type: 'Bearer', expires_in: 300, id_token: idToken },
    };
  }
}
