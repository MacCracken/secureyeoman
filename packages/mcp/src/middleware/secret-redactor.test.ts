import { describe, it, expect } from 'vitest';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSecretRedactor } from './secret-redactor.js';

describe('secret-redactor', () => {
  const redactor = createSecretRedactor();

  describe('sensitive keys', () => {
    it('should redact password fields', () => {
      const result = redactor.redact({ password: 'secret123' });
      expect(result).toEqual({ password: '[REDACTED]' });
    });

    it('should redact token fields', () => {
      const result = redactor.redact({ token: 'abc123', accessToken: 'xyz789' });
      expect(result).toEqual({ token: '[REDACTED]', accessToken: '[REDACTED]' });
    });

    it('should redact api_key fields', () => {
      const result = redactor.redact({ api_key: 'my-key', apiKey: 'another-key' });
      expect(result).toEqual({ api_key: '[REDACTED]', apiKey: '[REDACTED]' });
    });

    it('should redact secret fields', () => {
      const result = redactor.redact({ secret: 'shh', secretKey: 'super-secret' });
      expect(result).toEqual({ secret: '[REDACTED]', secretKey: '[REDACTED]' });
    });

    it('should redact tokenSecret', () => {
      const result = redactor.redact({ tokenSecret: 'secret-value-here' });
      expect(result).toEqual({ tokenSecret: '[REDACTED]' });
    });

    it('should not redact non-sensitive keys', () => {
      const result = redactor.redact({ name: 'test', id: '123' });
      expect(result).toEqual({ name: 'test', id: '123' });
    });
  });

  describe('string patterns', () => {
    it('should redact JWT tokens in strings', () => {
      const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def';
      const result = redactor.redact(`Token: ${jwt}`);
      expect(result).not.toContain(jwt);
      expect(result).toContain('[REDACTED]');
    });

    it('should redact Bearer tokens', () => {
      const result = redactor.redact('Authorization: Bearer q8Zr2_Lk0vT4.xN7wB1cY');
      expect(result).toBe('Authorization: Bearer [REDACTED]');
    });

    it('should redact Basic auth', () => {
      const result = redactor.redact('Authorization: Basic dXNlcjpwYXNz');
      expect(result).toBe('Authorization: Basic [REDACTED]');
    });

    it('should redact AWS access keys', () => {
      const result = redactor.redact('key: AKIAIOSFODNN7EXAMPLE');
      expect(result).toContain('[REDACTED]');
    });

    it('should redact private keys', () => {
      const result = redactor.redact(
        '-----BEGIN PRIVATE KEY-----\nMIIEvgIBAD...\n-----END PRIVATE KEY-----'
      );
      expect(result).toContain('[REDACTED]');
    });

    it('should not redact normal strings', () => {
      const result = redactor.redact('Hello, this is a normal message');
      expect(result).toBe('Hello, this is a normal message');
    });
  });

  describe('credentials in text', () => {
    // Put together at run time, so that no scanner takes this file for a leak.
    const alnum = 'q8Zr2Lk0vT4xN7wB1cYd6Hs9Jf3Gm5Pa8Qe2Rt';
    it.each([
      ['OpenAI', `sk-${alnum}`],
      ['OpenAI project', `sk-proj-${alnum}_-${alnum}`],
      ['Anthropic', `sk-ant-api03-${alnum}-${alnum}AA`],
      ['Stripe', `sk_live_${alnum.slice(0, 24)}`],
      ['GitHub', `ghp_${alnum.slice(0, 36)}`],
      ['GitHub fine-grained', `github_pat_${alnum}_${alnum}`],
      ['GitLab', `glpat-${alnum.slice(0, 20)}`],
      ['Slack', `xoxb-123456789012-${alnum}`],
      ['Google', `AIza${alnum.slice(0, 35)}`],
      ['AWS', 'AKIA' + 'Z7Q2W9X4T1R8M3K6'],
      ['SecureYeoman', `sck_${randomBytes(32).toString('base64url')}`],
      ['generic', `token_${alnum}`],
    ])('redacts a key of %s', (_issuer, key) => {
      for (const text of [
        `key=${key}`,
        `"${key}"`,
        `curl -H 'x: ${key}'`,
        JSON.stringify({ key }),
      ]) {
        const result = redactor.redact(text) as string;
        expect(result).toContain('[REDACTED]');
        expect(result).not.toContain(key.slice(-12));
      }
    });

    it('redacts every kind of private key, cut off or escaped too', () => {
      const pkcs8 = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
      const pem = pkcs8.export({ type: 'pkcs8', format: 'pem' }) as string;
      const sec1 = pkcs8.export({ type: 'sec1', format: 'pem' }) as string;
      const lines = Array.from({ length: 5 }, () =>
        randomBytes(52).toString('base64').slice(0, 70)
      );
      const openssh = `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`;
      for (const key of [pem, sec1, openssh]) {
        const secret = key.split('\n')[1]!.slice(5, 30);
        for (const text of [key, JSON.stringify({ file: key }), key.slice(0, key.length - 60)]) {
          const result = redactor.redact(`before\n${text}`) as string;
          expect(result).not.toContain(secret);
          expect(result).toMatch(/^before\n/);
        }
      }
    });

    it('redacts the password in a connection URL', () => {
      expect(redactor.redact('postgres://app:hunter2x@db:5432/app')).toBe(
        'postgres://app:[REDACTED]@db:5432/app'
      );
    });

    it('redacts credentials in JSON text, nested JSON included, and keeps it valid', () => {
      const value = { user: 'ana', password: 'hunter2-prod', client_secret: 'a"b\\c-77' };
      const result = redactor.redact(JSON.stringify(value)) as string;
      expect(JSON.parse(result)).toEqual({
        user: 'ana',
        password: '[REDACTED]',
        client_secret: '[REDACTED]',
      });

      const nested = redactor.redact(
        JSON.stringify({ body: JSON.stringify({ apiKey: 'plain-value', n: 1 }) }, null, 2)
      ) as string;
      expect(JSON.parse((JSON.parse(nested) as { body: string }).body)).toEqual({
        apiKey: '[REDACTED]',
        n: 1,
      });
    });
  });

  describe('text and data that hold no secret', () => {
    it.each([
      '# Basic usage',
      'Basic authentication is supported; so is Basic authorization.',
      'Bearer tokens are used',
      'the bearer authentication-scheme-of-the-gateway',
      'const authenticationMiddlewareFactory = createAuthenticationMiddleware();',
      'tokenizerConfigurationOverrides passwordResetConfirmationDialog apiVersion2BackwardsCompatible',
      'import { auth_sha256WithRSAEncryption } from "./x";',
      `const body = pem.replace("-----BEGIN PRIVATE KEY-----", "").replace("-----END PRIVATE KEY-----", "");`,
      '-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----',
      'DATABASE_URL=postgres://user:password@localhost:5432/app',
      'fetch(`https://${user}:${password}@example.com/v1`)',
      '{"password": "Your password", "apiKey": "${API_KEY}", "secretKey": "OPENAI_API_KEY"}',
      '{"password": {"type": "string"}, "token": "identifier", "apiKey": "", "authToken": "sk-..."}',
      '<div class="sk-folding-cube sk-circle12"></div>',
    ])('leaves %j alone', (text) => {
      expect(redactor.redact(text)).toBe(text);
    });

    it('leaves the source files of this service alone', () => {
      const root = fileURLToPath(new URL('../', import.meta.url));
      const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(
        (file) => file.endsWith('.ts') && !file.endsWith('.test.ts')
      );
      expect(files.length).toBeGreaterThan(50);
      for (const file of files) {
        const text = readFileSync(`${root}/${file}`, 'utf8');
        expect(redactor.redact(text) === text, file).toBe(true);
      }
    });

    it('leaves base64 data alone, in text and in image or resource content', () => {
      for (let i = 0; i < 50; i++) {
        const data = randomBytes(10_000).toString('base64');
        for (const text of [data, `data:image/png;base64,${data}`, JSON.stringify({ data })]) {
          expect(redactor.redact(text) === text).toBe(true);
        }
      }
      // Even where the data happens to spell a key.
      const data = 'AKIA' + 'Z7Q2W9X4T1R8M3K6';
      const content = [
        { type: 'image', data, mimeType: 'image/png' },
        { type: 'resource', resource: { uri: 'x:', mimeType: 'application/pdf', blob: data } },
      ];
      expect(redactor.redact({ content })).toEqual({ content });
      expect(redactor.redact({ content: [{ type: 'text', text: data }] })).toEqual({
        content: [{ type: 'text', text: '[REDACTED]' }],
      });
    });

    it('stays fast on long unusual input', () => {
      const start = performance.now();
      const units = ['a.', 'eyJ', '"password": "', '\\"', '-----BEGIN PRIVATE KEY-----', 'A', 'x:'];
      for (const unit of units) redactor.redact(unit.repeat(200_000 / unit.length));
      expect(performance.now() - start).toBeLessThan(5_000);
    });
  });

  describe('nested structures', () => {
    it('should redact deeply nested sensitive keys', () => {
      const result = redactor.redact({
        config: {
          auth: { password: 'secret', token: 'jwt' },
          name: 'test',
        },
      });
      expect(result).toEqual({
        config: {
          auth: { password: '[REDACTED]', token: '[REDACTED]' },
          name: 'test',
        },
      });
    });

    it('should redact strings in arrays', () => {
      const result = redactor.redact(['normal', 'Bearer q8Zr2_Lk0vT4.xN7wB1cY']);
      expect((result as string[])[0]).toBe('normal');
      expect((result as string[])[1]).toContain('[REDACTED]');
    });
  });

  describe('non-string/object values', () => {
    it('should pass through numbers', () => {
      expect(redactor.redact(42)).toBe(42);
    });

    it('should pass through booleans', () => {
      expect(redactor.redact(true)).toBe(true);
    });

    it('should pass through null', () => {
      expect(redactor.redact(null)).toBeNull();
    });

    it('should pass through undefined', () => {
      expect(redactor.redact(undefined)).toBeUndefined();
    });
  });
});
