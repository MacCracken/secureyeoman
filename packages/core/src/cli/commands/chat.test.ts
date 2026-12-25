import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gatewayError, runCommand, type Answer } from '../__tests__/run-command.js';
import { chatCommand } from './chat.js';

vi.mock('node:child_process', () => ({ execSync: vi.fn() }));

/** As both servers answer. */
const reply = {
  role: 'assistant',
  content: '**Hello**',
  model: 'claude-sonnet-4-6',
  provider: 'anthropic',
  tokensUsed: 30,
  brainContext: { memoriesUsed: 0, knowledgeUsed: 0, contextSnippets: [] },
};
const strategy = { id: 's-1', slug: 'cot', name: 'Chain of Thought', promptPrefix: 'Go slowly.' };

const server: Answer = ({ path, query }) => {
  switch (path) {
    case '/api/v1/soul/personalities':
      return { personalities: [{ id: 'p-1', name: 'FRIDAY' }], total: 1 };
    case '/api/v1/soul/strategies/slug/cot':
      return strategy;
    case '/api/v1/soul/prompt/preview':
      return { prompt: `You are ${query.personalityId ?? 'active'}.`, estimatedTokens: 4 };
    case '/api/v1/chat':
      return reply;
    default:
      return undefined;
  }
};
const chat = (...argv: string[]) => runCommand(chatCommand, argv, server);
const answering = (content: string): Answer => {
  return (request) => (request.path === '/api/v1/chat' ? { ...reply, content } : server(request));
};

const realStdin = process.stdin;
function stdin(input: string | undefined): void {
  const stream = Object.assign(new PassThrough(), { isTTY: input === undefined });
  if (input !== undefined) stream.end(input);
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
}

beforeEach(() => {
  vi.mocked(execSync).mockReset();
  stdin(undefined);
});
afterEach(() => {
  Object.defineProperty(process, 'stdin', { value: realStdin, configurable: true });
});

describe('chat', () => {
  it.each(['--help', '-h'])('shows help with %s', async (flag) => {
    const { code, out } = await chat(flag);
    expect(code).toBe(0);
    expect(out).toContain('Usage: secureyeoman chat');
  });

  it('refuses no message and an unknown format', async () => {
    expect(await chat()).toMatchObject({
      code: 1,
      err: expect.stringContaining('No message provided'),
    });
    expect(await chat('--format', 'xml', 'Hi')).toMatchObject({
      code: 1,
      err: 'Invalid format: xml. Must be markdown, json, or plain\n',
    });
  });

  it('prints the reply', async () => {
    const { code, out, err, requests } = await chat('How', 'are you?', '--token', 'jwt');
    expect(requests).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: '/api/v1/chat',
        body: { message: 'How are you?' },
      }),
    ]);
    expect(requests[0]!.headers.Authorization).toBe('Bearer jwt');
    expect({ code, out, err }).toEqual({ code: 0, out: '**Hello**\n', err: '' });
    expect((await chat('--format', 'plain', 'Hi')).out).toBe('Hello\n');
    expect((await runCommand(chatCommand, ['Hi'], answering('line\n'))).out).toBe('line\n');
  });

  it('sends the IDs of the personality and the strategy', async () => {
    const { code, requests } = await chat('-p', 'friday', '--strategy', 'cot', 'Hi');
    expect(code).toBe(0);
    // The server silently takes the active personality for an ID that it does not know.
    expect(requests.at(-1)!.body).toEqual({
      message: 'Hi',
      personalityId: 'p-1',
      strategyId: 's-1',
    });
  });

  it('sends nothing to an unknown personality or with an unknown strategy', async () => {
    const nobody = await chat('-p', 'nobody', 'Hi');
    expect(nobody).toMatchObject({ code: 1, err: 'Error: Personality not found: nobody\n' });
    const other = await chat('--strategy', 'a/b', 'Hi');
    expect(other.code).toBe(1);
    expect(other.err).toContain('Strategy "a/b": Not found (HTTP 404)');
    for (const { requests } of [nobody, other]) {
      expect(requests.map((r) => r.path)).not.toContain('/api/v1/chat');
    }
  });

  it.each([['--json'], ['--format', 'json']])('prints JSON with %s', async (...flags) => {
    const { code, out } = await chat(...flags, '-p', 'friday', 'Hi');
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({
      response: '**Hello**',
      conversationId: null,
      model: 'claude-sonnet-4-6',
      personality: 'friday',
      strategy: null,
      tokensUsed: 30,
      elapsedMs: expect.any(Number),
    });
  });

  it('reads the message from a pipe', async () => {
    stdin('Piped text\n');
    expect((await chat()).requests[0]!.body).toEqual({ message: 'Piped text' });
    stdin('Piped text\n');
    expect((await chat('Summarize:', '-')).requests[0]!.body).toEqual({
      message: 'Summarize: Piped text',
    });
    stdin('Piped text\n');
    expect((await chat('-')).requests[0]!.body).toEqual({ message: 'Piped text' });
  });

  it('previews the system prompt with --dry-run', async () => {
    const argv = ['--dry-run', '-p', 'friday', '--strategy', 'cot', 'Hi'];
    const { code, out, requests } = await chat(...argv);
    expect(code).toBe(0);
    expect(requests.map((r) => r.path)).not.toContain('/api/v1/chat');
    expect(out).toBe(
      '--- SYSTEM PROMPT ---\nYou are p-1.\n' +
        '--- STRATEGY: Chain of Thought ---\nGo slowly.\n--- MESSAGE ---\nHi\n'
    );
    expect(JSON.parse((await chat(...argv, '--json')).out)).toEqual({
      prompt: 'You are p-1.',
      estimatedTokens: 4,
      strategy: 'Go slowly.',
      message: 'Hi',
    });
    expect((await chat('--dry-run', 'Hi')).out).toContain('You are active.');
    const refused = await runCommand(chatCommand, ['--dry-run', 'Hi'], () =>
      gatewayError(403, 'Forbidden', 'No access')
    );
    expect(refused).toMatchObject({
      code: 1,
      out: '',
      err: 'Failed to preview the prompt: No access (HTTP 403)\n',
    });
  });

  it('writes the reply to a file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sy-chat-'));
    try {
      const { code } = await chat('-o', join(dir, 'reply.md'), 'Hi');
      expect(code).toBe(0);
      expect(readFileSync(join(dir, 'reply.md'), 'utf8')).toBe('**Hello**\n');
      const failed = await chat('-o', join(dir, 'none', 'reply.md'), 'Hi');
      expect(failed.code).toBe(1);
      expect(failed.err).toContain('ENOENT');
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('copies the reply', async () => {
    expect((await chat('--copy', 'Hi')).code).toBe(0);
    expect(execSync).toHaveBeenCalledWith(expect.any(String), {
      input: '**Hello**\n',
      // With an output pipe the command waits until xclip ends.
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    vi.mocked(execSync).mockImplementation(() => {
      throw new Error('not found');
    });
    const { code, out, err } = await chat('--copy', 'Hi');
    expect(code).toBe(1);
    expect(out).toBe('**Hello**\n');
    expect(err).toContain('Failed to copy to clipboard');
  });

  it('shows the model and the tokens on a terminal', async () => {
    const { code, err } = await runCommand(chatCommand, ['Hi'], server, true);
    expect(code).toBe(0);
    expect(err).toContain('Done');
    expect(err).toMatch(/\[model: claude-sonnet-4-6 \| tokens: 30 \| \d+ms\]/);
  });

  it('shows why the server refuses', async () => {
    const { code, out, err } = await runCommand(chatCommand, ['Hi'], () =>
      gatewayError(502, 'Bad Gateway', 'AI request failed: no key')
    );
    expect({ code, out, err }).toEqual({
      code: 1,
      out: '',
      err: 'Chat failed: AI request failed: no key (HTTP 502)\n',
    });
    const license = await runCommand(chatCommand, ['Hi'], () =>
      Response.json({ error: 'x', feature: 'adaptive_learning' }, { status: 402 })
    );
    expect(license.code).toBe(1);
    expect(license.err).toContain('Enterprise license (feature: adaptive_learning)');
    const down = await runCommand(chatCommand, ['Hi'], () => {
      throw new Error('ECONNREFUSED');
    });
    expect(down.code).toBe(1);
    expect(down.err).toContain('is the server running?');
  });
});
