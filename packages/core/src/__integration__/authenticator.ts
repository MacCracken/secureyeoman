/**
 * A passkey in software: what a browser and an authenticator answer to the options of
 * `navigator.credentials.create()` and `.get()`.
 */

import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as signBytes,
  type KeyObject,
} from 'node:crypto';

const PRESENT = 0x01;
const VERIFIED = 0x04;
const HAS_KEY = 0x40;

const cborBytes = (b: Buffer): Buffer =>
  Buffer.concat([
    b.length < 24
      ? Buffer.from([0x40 | b.length])
      : b.length < 256
        ? Buffer.from([0x58, b.length])
        : Buffer.from([0x59, b.length >> 8, b.length & 0xff]),
    b,
  ]);

function coseKey(key: KeyObject): Buffer {
  const jwk = key.export({ format: 'jwk' });
  const part = (name: 'x' | 'y' | 'n' | 'e') => cborBytes(Buffer.from(jwk[name]!, 'base64url'));
  return jwk.kty === 'EC'
    ? // {1: 2, 3: -7, -1: 1, -2: x, -3: y}
      Buffer.concat([
        Buffer.from('a5010203262001', 'hex'),
        Buffer.from([0x21]),
        part('x'),
        Buffer.from([0x22]),
        part('y'),
      ])
    : // {1: 3, 3: -257, -1: n, -2: e}
      Buffer.concat([
        Buffer.from('a401030339010020', 'hex'),
        part('n'),
        Buffer.from([0x21]),
        part('e'),
      ]);
}

export interface PasskeyAnswer {
  /** The page that asked. */
  origin: string;
  rpId?: string;
  /** Whether the user has given the PIN or a fingerprint. */
  verified?: boolean;
}

export class Passkey {
  readonly id = randomBytes(32).toString('base64url');
  counter = 0;
  private readonly keys;

  constructor(alg: 'ES256' | 'RS256' = 'ES256') {
    this.keys =
      alg === 'ES256'
        ? generateKeyPairSync('ec', { namedCurve: 'P-256' })
        : generateKeyPairSync('rsa', { modulusLength: 2048 });
  }

  /** The body of `register/verify`. */
  register(options: { challenge: string }, answer: PasskeyAnswer) {
    const id = Buffer.from(this.id, 'base64url');
    const authData = Buffer.concat([
      this.authenticatorData(answer, HAS_KEY),
      Buffer.alloc(16),
      Buffer.from([0, id.length]),
      id,
      coseKey(this.keys.publicKey),
    ]);
    // {fmt: "none", attStmt: {}, authData}
    const attestation = Buffer.concat([
      Buffer.from('a363666d74646e6f6e656761747453746d74a0686175746844617461', 'hex'),
      cborBytes(authData),
    ]);
    return {
      challenge: options.challenge,
      response: {
        id: this.id,
        rawId: this.id,
        type: 'public-key',
        response: {
          clientDataJSON: clientData('webauthn.create', options.challenge, answer.origin),
          attestationObject: attestation.toString('base64url'),
        },
      },
    };
  }

  /** The body of `authenticate/verify`. */
  signIn(options: { challenge: string }, answer: PasskeyAnswer) {
    this.counter++;
    const authData = this.authenticatorData(answer);
    const clientDataJSON = clientData('webauthn.get', options.challenge, answer.origin);
    const signed = Buffer.concat([
      authData,
      createHash('sha256').update(Buffer.from(clientDataJSON, 'base64url')).digest(),
    ]);
    return {
      challenge: options.challenge,
      response: {
        id: this.id,
        rawId: this.id,
        type: 'public-key',
        response: {
          clientDataJSON,
          authenticatorData: authData.toString('base64url'),
          signature: signBytes('sha256', signed, this.keys.privateKey).toString('base64url'),
        },
      },
    };
  }

  private authenticatorData(answer: PasskeyAnswer, flags = 0): Buffer {
    const { origin, rpId = new URL(origin).hostname, verified = true } = answer;
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    return Buffer.concat([
      createHash('sha256').update(rpId).digest(),
      Buffer.from([PRESENT | (verified ? VERIFIED : 0) | flags]),
      counter,
    ]);
  }
}

function clientData(type: string, challenge: string, origin: string): string {
  return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false })).toString(
    'base64url'
  );
}
