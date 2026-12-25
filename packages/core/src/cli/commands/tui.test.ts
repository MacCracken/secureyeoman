import { afterEach, describe, expect, it, vi } from 'vitest';
import { gatewayError, runCommand, type Answer } from '../__tests__/run-command.js';
import { fakeTerminal, restoreTerminal } from '../__tests__/terminal.js';
import { tuiCommand } from './tui.js';

afterEach(restoreTerminal);

const health = {
  status: 'ok',
  version: '0.5.5',
  uptime: 61_000,
  networkMode: 'local',
  checks: { database: true },
};
const stream = (...events: object[]): Response =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
const server: Answer = ({ path }) => {
  switch (path) {
    case '/health':
      return health;
    case '/api/v1/soul/personality':
      return { personality: { id: 'p-1', name: 'FRIDAY' } };
    case '/api/v1/model/info':
      return { current: { provider: 'anthropic', model: 'claude-sonnet-4-6' }, available: {} };
    case '/api/v1/chat/stream':
      return stream(
        { type: 'content_delta', content: 'Hel' },
        { type: 'done', content: 'Hello there', model: 'm', provider: 'p', tokensUsed: 3 }
      );
    default:
      return undefined;
  }
};

/** Runs the TUI, types each line once the screen shows the text before it, and quits. */
async function session(answer: Answer, steps: [waitFor: string, keys: string][], last: string) {
  const { keys, screen } = fakeTerminal();
  const running = runCommand(tuiCommand, ['--token', 'jwt'], answer);
  for (const [waitFor, input] of steps) {
    await vi.waitFor(() => {
      expect(screen.text).toContain(waitFor);
    });
    screen.text = '';
    keys.write(input);
  }
  await vi.waitFor(() => {
    expect(screen.text).toContain(last);
  });
  const { text } = screen;
  keys.write('\x03');
  return { ...(await running), text, screen };
}
const READY = 'Type a message';

describe('tui', () => {
  it.each(['--help', '-h'])('shows help with %s', async (flag) => {
    const { code, out } = await runCommand(tuiCommand, [flag]);
    expect(code).toBe(0);
    expect(out).toContain('--url');
    expect(out).toContain('--token');
    expect(tuiCommand.aliases).toContain('dashboard');
  });

  it.each([
    { stdin: true, stdout: false },
    // Nothing could end it without a keyboard.
    { stdin: false, stdout: true },
  ])('refuses to start without a terminal: %o', async (isTTY) => {
    fakeTerminal(isTTY);
    const { code, err, requests } = await runCommand(tuiCommand, []);
    expect(code).toBe(1);
    expect(err).toContain('TTY');
    expect(requests).toEqual([]);
  });

  it('shows the status, the personality and the model', async () => {
    const { code, text, requests } = await session(server, [], READY);
    expect(code).toBe(0);
    expect(text).toMatch(/Status +OK/);
    expect(text).toContain('Uptime    1m 1s    v0.5.5');
    expect(text).toMatch(/Identity +FRIDAY/);
    expect(text).toContain('Model     claude-sonnet-4-6 (anthropic)');
    expect(requests.map((r) => r.path)).toEqual([
      '/health',
      '/api/v1/soul/personality',
      '/api/v1/model/info',
    ]);
    expect(requests.every((r) => r.headers.Authorization === 'Bearer jwt')).toBe(true);
  });

  it('shows what does not work', async () => {
    const down = await session(
      (request) =>
        request.path === '/health'
          ? Response.json(
              { ...health, status: 'error', checks: { database: false } },
              { status: 503 }
            )
          : server(request),
      [],
      READY
    );
    expect(down.text).toMatch(/Status +error/);
    expect(down.text).toContain('Not working: database');

    const refused = await session(
      (request) =>
        request.path === '/health'
          ? health
          : gatewayError(401, 'Unauthorized', 'Missing authentication credentials'),
      [],
      READY
    );
    expect(refused.text).toContain('Missing authentication credentials (HTTP 401). Pass --token');
  });

  it('chats, and sends what was said before', async () => {
    const { requests } = await session(
      server,
      [
        [READY, 'Hi\r'],
        ['Hello there', 'More\r'],
      ],
      'Hello there'
    );
    const chats = requests.filter((r) => r.path === '/api/v1/chat/stream');
    expect(chats.map((r) => [r.method, r.headers.Authorization])).toEqual([
      ['POST', 'Bearer jwt'],
      ['POST', 'Bearer jwt'],
    ]);
    expect(chats[0]!.body).toEqual({ message: 'Hi', history: [] });
    expect(chats[1]!.body).toEqual({
      message: 'More',
      history: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello there' },
      ],
    });
  });

  it.each([
    [
      () => gatewayError(400, 'Bad Request', 'Message blocked: invalid content'),
      'Request failed: Message blocked: invalid content (HTTP 400)',
    ],
    [() => stream({ type: 'error', message: 'No key' }), 'Error: No key'],
    [
      () => stream({ type: 'content_delta', content: 'Half a' }),
      'The connection ended during the reply. Half a',
    ],
    [
      () => {
        throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND sy') });
      },
      'Cannot reach http://127.0.0.1:18789: getaddrinfo ENOTFOUND sy',
    ],
  ])('shows why there is no reply (%#)', async (reply, shown) => {
    const { code } = await session(
      (request) => (request.path === '/api/v1/chat/stream' ? reply() : server(request)),
      [[READY, 'Hi\r']],
      shown
    );
    expect(code).toBe(0);
  });

  it('breaks an open request off at the end, and leaves the shell alone', async () => {
    const { keys, screen } = fakeTerminal();
    const realFetch = globalThis.fetch;
    let signal: AbortSignal | null | undefined;
    const running = runCommand(tuiCommand, [], server);
    const fake = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      if (!String(input).endsWith('/chat/stream')) return fake(input, init);
      signal = init?.signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new Error('aborted'));
        });
      });
    };
    await vi.waitFor(() => {
      expect(screen.text).toContain(READY);
    });
    keys.write('Hi\r');
    await vi.waitFor(() => {
      expect(signal).toBeDefined();
    });
    keys.write('\x03');
    expect((await running).code).toBe(0);
    expect(signal!.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.text.endsWith('\x1b[?1049l')).toBe(true);
    globalThis.fetch = realFetch;
  });
});
