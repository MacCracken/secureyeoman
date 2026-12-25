import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createSecretRedactor } from '../middleware/secret-redactor.js';
import { createHttpClient, pathSegment, wrapToolHandler } from './tool-utils.js';
import type { ToolMiddleware } from './index.js';

function noopMiddleware(): ToolMiddleware {
  return {
    rateLimiter: { check: () => ({ allowed: true }), reset: vi.fn(), wrap: vi.fn() },
    inputValidator: { validate: () => ({ valid: true, blocked: false, warnings: [] }) },
    auditLogger: { log: vi.fn(), wrap: (_t: string, _a: unknown, fn: () => unknown) => fn() },
    secretRedactor: { redact: (v: unknown) => v },
  } as unknown as ToolMiddleware;
}

describe('wrapToolHandler', () => {
  it('should execute handler and return result', async () => {
    const mw = noopMiddleware();
    const handler = wrapToolHandler('test', mw, async () => ({
      content: [{ type: 'text' as const, text: 'Hello' }],
    }));

    const result = await handler({});
    expect(result.content[0]!.text).toBe('Hello');
  });

  it('should block when rate limited', async () => {
    const mw = noopMiddleware();
    mw.rateLimiter.check = () => ({ allowed: false, retryAfterMs: 500 });

    const handler = wrapToolHandler('test', mw, async () => ({
      content: [{ type: 'text' as const, text: 'Should not reach' }],
    }));

    const result = await handler({});
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('Rate limit');
  });

  it('should block when input validation fails', async () => {
    const mw = noopMiddleware();
    mw.inputValidator.validate = () => ({
      valid: false,
      blocked: true,
      blockReason: 'SQL injection detected',
      warnings: [],
    });

    const handler = wrapToolHandler('test', mw, async () => ({
      content: [{ type: 'text' as const, text: 'Should not reach' }],
    }));

    const result = await handler({ query: "'; DROP TABLE --" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('blocked');
  });

  it('should catch handler errors and return error result', async () => {
    const mw = noopMiddleware();
    const handler = wrapToolHandler('failing_tool', mw, async () => {
      throw new Error('Something broke');
    });

    const result = await handler({});
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('Something broke');
  });

  it('redacts secrets that an error quotes', async () => {
    const mw = { ...noopMiddleware(), secretRedactor: createSecretRedactor() };
    const handler = wrapToolHandler('failing_tool', mw, async () => {
      throw new Error('git diff: stopped after 30 s\n+dsn = postgres://app:hunter2x@db/app');
    });

    const { content, isError } = await handler({});
    expect(isError).toBe(true);
    expect(content[0]).toEqual({
      type: 'text',
      text: 'Tool "failing_tool" failed: git diff: stopped after 30 s\n+dsn = postgres://app:[REDACTED]@db/app',
    });
  });

  it('should apply audit logging via wrap', async () => {
    const mw = noopMiddleware();
    const wrapSpy = vi.fn((_t: string, _a: unknown, fn: () => unknown) => fn());
    mw.auditLogger.wrap = wrapSpy;

    const handler = wrapToolHandler('test', mw, async () => ({
      content: [{ type: 'text' as const, text: 'ok' }],
    }));

    await handler({ q: 'hello' });
    expect(wrapSpy).toHaveBeenCalledWith('test', { q: 'hello' }, expect.any(Function));
  });

  it('should apply secret redaction to output', async () => {
    const mw = noopMiddleware();
    mw.secretRedactor.redact = () => ({
      content: [{ type: 'text', text: '[REDACTED]' }],
    });

    const handler = wrapToolHandler('test', mw, async () => ({
      content: [{ type: 'text' as const, text: 'secret-jwt-token' }],
    }));

    const result = await handler({});
    expect(result.content[0]!.text).toBe('[REDACTED]');
  });
});

describe('createHttpClient time limits', () => {
  // /silent never answers; /stuck sends the headers and half of the body.
  const server = http.createServer((req, res) => {
    if (req.url === '/stuck') res.writeHead(200).write('{"half":');
    if (req.url === '/ok') res.end('{"fine":true}');
    if (req.url === '/diff') res.end('+added\n');
    if (req.url === '/refused') res.writeHead(502).end('upstream is down');
  });
  let base: string;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['/silent', '/stuck'])(
    'fails a request to %s instead of waiting for ever',
    async (path) => {
      await expect(createHttpClient(base).post(path, {}, 200)).rejects.toThrow(
        `No answer from ${base} within 0.2 s`
      );
    }
  );

  it('limits every method by default', async () => {
    const limits: number[] = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      limits.push(ms);
      return timeout(200);
    });
    const client = createHttpClient(base);
    for (const method of ['get', 'post', 'put', 'patch', 'delete'] as const) {
      await expect(client[method]('/silent')).rejects.toThrow('No answer');
    }
    expect(limits).toEqual([30_000, 120_000, 120_000, 120_000, 120_000]);
  });

  it('returns an answer that comes in time', async () => {
    expect(await createHttpClient(base).get('/ok')).toEqual({
      ok: true,
      status: 200,
      body: { fine: true },
    });
  });

  it.each(['/v1/agents/..', '/v1/agents/%2e%2e/exec', '/v1/./ok'])(
    'does not send %s, which means another path',
    async (path) => {
      await expect(createHttpClient(base).get(path)).rejects.toThrow('Not a valid path');
    }
  );

  it('keeps a body that is not JSON', async () => {
    expect((await createHttpClient(base).get('/diff')).body).toBe('+added\n');
    expect((await createHttpClient(base).get('/refused')).body).toBe('upstream is down');
  });
});

describe('pathSegment', () => {
  it('encodes what would end or leave the segment', () => {
    expect(pathSegment('a/../b?c#d%2e é')).toBe('a%2F..%2Fb%3Fc%23d%252e%20%C3%A9');
    expect(pathSegment(7)).toBe('7');
  });

  it.each(['', '.', '..'])('refuses %j', (value) => {
    expect(() => pathSegment(value)).toThrow('Not a valid name or id');
  });
});
