import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { trainingCommand } from './training.js';
import type { CommandContext } from '../router.js';

// ─── Mock fetch ──────────────────────────────────────────────────────
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// ─── Helpers ─────────────────────────────────────────────────────────

function makeCtx(argv: string[] = []): CommandContext & { outLines: string[]; errLines: string[] } {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    argv,
    stdout: {
      write: (s: string) => {
        outLines.push(s);
        return true;
      },
    } as any,
    stderr: {
      write: (s: string) => {
        errLines.push(s);
        return true;
      },
    } as any,
    outLines,
    errLines,
  };
}

/** The answer of the export route: chunks of lines. */
function streamed(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(ReadableStream.from(chunks.map((chunk) => encoder.encode(chunk))));
}

/** An error as the gateway sends it. */
function failure(status: number, message: string): Response {
  return Response.json({ error: 'Error', message, statusCode: status }, { status });
}

const sentBody = () => JSON.parse(mockFetch.mock.calls[0]![1].body as string);

describe('trainingCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('has name training and alias train', () => {
    expect(trainingCommand.name).toBe('training');
    expect(trainingCommand.aliases).toContain('train');
  });

  describe('help', () => {
    it('shows usage and exits 0 when --help passed', async () => {
      const ctx = makeCtx(['--help']);
      const code = await trainingCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.outLines.join('')).toContain('Usage:');
    });

    it('shows usage and exits 0 when no args', async () => {
      const ctx = makeCtx([]);
      const code = await trainingCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.outLines.join('')).toContain('Usage:');
    });

    it('shows usage with -h alias', async () => {
      const ctx = makeCtx(['-h']);
      const code = await trainingCommand.run(ctx);
      expect(code).toBe(0);
    });
  });

  describe('stats action', () => {
    it('prints stats in human-readable format', async () => {
      // apiCall uses fetch internally; mock the fetch (must include headers.get)
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: (k: string) => (k === 'content-type' ? 'application/json' : null) },
        json: async () => ({ conversations: 42, memories: 100, knowledge: 5 }),
      });

      const ctx = makeCtx(['stats']);
      const code = await trainingCommand.run(ctx);
      expect(code).toBe(0);
      const out = ctx.outLines.join('');
      expect(out).toContain('42');
      expect(out).toContain('100');
      expect(out).toContain('5');
    });

    it('prints stats as JSON with --json', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: (k: string) => (k === 'content-type' ? 'application/json' : null) },
        json: async () => ({ conversations: 7, memories: 3, knowledge: 1 }),
      });

      const ctx = makeCtx(['--json', 'stats']);
      const code = await trainingCommand.run(ctx);
      expect(code).toBe(0);
      const parsed = JSON.parse(ctx.outLines.join(''));
      expect(parsed.conversations).toBe(7);
    });

    it('returns 1 on stats API error', async () => {
      mockFetch.mockResolvedValueOnce(failure(503, 'Conversation storage not available'));
      const ctx = makeCtx(['stats']);
      const code = await trainingCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.errLines.join('')).toContain(
        'Failed to get training stats: Conversation storage not available (HTTP 503)'
      );
    });
  });

  describe('export action', () => {
    it('streams response to stdout', async () => {
      mockFetch.mockResolvedValueOnce(streamed(['{"conversations":[]}', '\n']));

      const ctx = makeCtx(['export']);
      const code = await trainingCommand.run(ctx);
      expect(code).toBe(0);
      expect(ctx.outLines.join('')).toContain('conversations');
    });

    it('accepts --format instruction', async () => {
      mockFetch.mockResolvedValueOnce(streamed(['line\n']));

      const ctx = makeCtx(['export', '--format', 'instruction']);
      await trainingCommand.run(ctx);
      const body = sentBody();
      expect(body.format).toBe('instruction');
    });

    it('accepts --format raw', async () => {
      mockFetch.mockResolvedValueOnce(streamed(['data\n']));
      const ctx = makeCtx(['export', '--format', 'raw']);
      await trainingCommand.run(ctx);
      const body = sentBody();
      expect(body.format).toBe('raw');
    });

    it('returns 1 for invalid format', async () => {
      const ctx = makeCtx(['export', '--format', 'badformat']);
      const code = await trainingCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.errLines.join('')).toContain('Invalid format');
    });

    it('returns 1 when export API fails', async () => {
      mockFetch.mockResolvedValueOnce(failure(422, 'Bad request'));
      const ctx = makeCtx(['export']);
      const code = await trainingCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.errLines.join('')).toContain('Export failed: Bad request (HTTP 422)');
    });

    it('returns 1 when response body is null', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, status: 200, body: null });
      const ctx = makeCtx(['export']);
      const code = await trainingCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.errLines.join('')).toContain('No response body');
    });

    it('passes --from, --to, --limit to request body', async () => {
      mockFetch.mockResolvedValueOnce(streamed(['data\n']));
      const ctx = makeCtx(['export', '--from', '1000', '--to', '2000', '--limit', '50']);
      await trainingCommand.run(ctx);
      const body = sentBody();
      expect(body.from).toBe(1000);
      expect(body.to).toBe(2000);
      expect(body.limit).toBe(50);
    });

    it('shows an error that is not JSON', async () => {
      mockFetch.mockResolvedValueOnce(new Response('upstream is down', { status: 502 }));
      const ctx = makeCtx(['export']);
      expect(await trainingCommand.run(ctx)).toBe(1);
      expect(ctx.errLines.join('')).toContain('Export failed: upstream is down (HTTP 502)');
    });

    it('explains a missing license', async () => {
      mockFetch.mockResolvedValueOnce(
        Response.json({ error: 'enterprise_license_required', feature: 'x' }, { status: 402 })
      );
      const ctx = makeCtx(['export']);
      expect(await trainingCommand.run(ctx)).toBe(1);
      expect(ctx.errLines.join('')).toContain('requires an Enterprise license (feature: x)');
    });

    it('says why the server cannot be reached', async () => {
      mockFetch.mockRejectedValueOnce(
        new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:1') })
      );
      const ctx = makeCtx(['export', '--url', 'http://127.0.0.1:1']);
      expect(await trainingCommand.run(ctx)).toBe(1);
      expect(ctx.errLines.join('')).toContain(
        'Cannot reach http://127.0.0.1:1: connect ECONNREFUSED 127.0.0.1:1'
      );
    });

    it('fails when the server breaks off with an error line', async () => {
      mockFetch.mockResolvedValueOnce(
        streamed(['{"conversations":[]}\n', '{"error":"database \\"x\\" is gone"}\n'])
      );
      const ctx = makeCtx(['export']);
      expect(await trainingCommand.run(ctx)).toBe(1);
      expect(ctx.errLines.join('')).toContain(
        'Export failed, the output is incomplete: database "x" is gone'
      );
    });

    it('does not take a conversation for an error', async () => {
      mockFetch.mockResolvedValueOnce(
        streamed(['=== Conversation c ===\n[USER]: a\n[ASSISTANT]: b\n{"error":"x"}\n\n'])
      );
      expect(await trainingCommand.run(makeCtx(['export', '--format', 'raw']))).toBe(0);
    });

    it('sets no time limit for the whole download', async () => {
      mockFetch.mockResolvedValueOnce(streamed(['x\n']));
      await trainingCommand.run(makeCtx(['export']));
      expect(mockFetch.mock.calls[0]![1].signal).toBeUndefined();
    });

    it.each(['sck_key', 'jwt'])('sends the token %s in the right header', async (token) => {
      mockFetch.mockResolvedValueOnce(streamed(['x\n']));
      await trainingCommand.run(makeCtx(['export', '--token', token]));
      expect(mockFetch.mock.calls[0]![1].headers).toMatchObject(
        token === 'jwt' ? { Authorization: 'Bearer jwt' } : { 'X-API-Key': 'sck_key' }
      );
    });

    it.each(['--from', '--to', '--limit'])('rejects a %s that is no number', async (flag) => {
      const ctx = makeCtx(['export', flag, '2026-01-01']);
      expect(await trainingCommand.run(ctx)).toBe(1);
      expect(ctx.errLines.join('')).toContain(`Invalid ${flag}: 2026-01-01`);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('passes every --personality-id', async () => {
      mockFetch.mockResolvedValueOnce(streamed(['x\n']));
      await trainingCommand.run(
        makeCtx(['export', '--personality-id', 'a', '--personality-id=b', '--personality-id', 'c'])
      );
      expect(sentBody().personalityIds).toEqual(['a', 'b', 'c']);
    });

    describe('--out', () => {
      let dir: string;
      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'sy-training-'));
      });
      afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      it('writes the whole dataset to a file for its owner only', async () => {
        const out = join(dir, 'data.jsonl');
        mockFetch.mockResolvedValueOnce(streamed(['{"a":"\u00e4"}\n', '{"b":2}\n']));
        expect(await trainingCommand.run(makeCtx(['export', '--out', out]))).toBe(0);
        expect(readFileSync(out, 'utf8')).toBe('{"a":"\u00e4"}\n{"b":2}\n');
        expect(statSync(out).mode & 0o777).toBe(0o600);
      });

      it('leaves an existing file alone when the server refuses', async () => {
        const out = join(dir, 'data.jsonl');
        writeFileSync(out, 'earlier export');
        mockFetch.mockResolvedValueOnce(failure(401, 'Invalid or expired token'));
        expect(await trainingCommand.run(makeCtx(['export', '--out', out]))).toBe(1);
        // A file that the command had opened would be empty after a moment.
        await new Promise((done) => setTimeout(done, 50));
        expect(readFileSync(out, 'utf8')).toBe('earlier export');
      });

      it('fails when the file cannot be written', async () => {
        mockFetch.mockResolvedValueOnce(streamed(['x\n']));
        const ctx = makeCtx(['export', '--out', join(dir, 'missing', 'data.jsonl')]);
        expect(await trainingCommand.run(ctx)).toBe(1);
        expect(ctx.errLines.join('')).toContain('ENOENT');
        expect(ctx.errLines.join('')).not.toContain('Export complete');
      });
    });

    it('passes --personality-id to request body', async () => {
      mockFetch.mockResolvedValueOnce(streamed(['data\n']));
      const ctx = makeCtx(['export', '--personality-id', 'pid-1']);
      await trainingCommand.run(ctx);
      const body = sentBody();
      expect(body.personalityIds).toEqual(['pid-1']);
    });
  });

  describe('unknown action', () => {
    it('returns 1 for unrecognised action', async () => {
      const ctx = makeCtx(['bogus-action']);
      const code = await trainingCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.errLines.join('')).toContain('Unknown action');
    });
  });

  describe('error handling', () => {
    it('catches thrown errors and returns 1', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network error'));
      const ctx = makeCtx(['stats']);
      const code = await trainingCommand.run(ctx);
      expect(code).toBe(1);
      expect(ctx.errLines.join('')).toContain('Network error');
    });
  });
});
