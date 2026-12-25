import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerBrowserRoutes } from '../../browser/browser-routes.js';
import type { BrowserSessionStorage } from '../../browser/storage.js';
import { runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import { browserCommand } from './browser.js';

const session = {
  id: '019a0000-0000-7000-8000-000000000001',
  status: 'active',
  url: 'https://example.com',
  toolName: 'browser_navigate',
  createdAt: '2026-02-18T10:00:00.000Z',
};

const storage = {
  listSessions: vi.fn(async () => ({ sessions: [session], total: 45 })),
  getSession: vi.fn(async (id: string) => (id === session.id ? session : null)),
  getSessionStats: vi.fn(async () => ({ total: 10, active: 2, closed: 8, failed: 0 })),
};

let server: Answer;
beforeEach(async () => {
  vi.clearAllMocks();
  const app = Fastify();
  registerBrowserRoutes(app, {
    browserSessionStorage: storage as unknown as BrowserSessionStorage,
    browserConfig: { exposeBrowser: true },
  });
  await app.ready();
  server = servedBy(app);
});

const browser = (...argv: string[]) => runCommand(browserCommand, argv, server);

describe('browser', () => {
  it.each(['--help', '-h'])('shows help with %s', async (flag) => {
    const { code, out } = await browser(flag);
    expect(code).toBe(0);
    expect(out).toContain('Usage');
    expect(out).toContain('--token');
  });

  it.each([[], ['list']])('lists the sessions: %s', async (...argv) => {
    const { code, out } = await browser(...argv);
    expect(code).toBe(0);
    expect(out).toContain('Browser sessions: 1 of 45');
    expect(out).toContain(session.id);
    expect(out).toContain('2026-02-18 10:00:00');
    expect(out).toContain('browser_navigate');
  });

  it('passes the limit on', async () => {
    await browser('list', '--limit', '3');
    expect(storage.listSessions).toHaveBeenCalledWith(expect.objectContaining({ limit: 3 }));
  });

  it('says that there are no sessions', async () => {
    storage.listSessions.mockResolvedValueOnce({ sessions: [], total: 0 });
    expect((await browser('list')).out).toContain('No browser sessions');
  });

  it('shows stats, config and a session', async () => {
    expect((await browser('stats')).out).toContain('active: 2');
    expect((await browser('config')).out).toContain('exposeBrowser');
    expect((await browser('session', session.id)).out).toContain('https://example.com');
  });

  it.each([['list'], ['stats'], ['config'], ['session', session.id]])(
    'prints JSON and sends the token: %s',
    async (...argv) => {
      const { code, out, requests } = await browser(...argv, '--json', '--token', 'jwt');
      expect(code).toBe(0);
      expect(() => JSON.parse(out)).not.toThrow();
      expect(requests[0]!.headers.Authorization).toBe('Bearer jwt');
    }
  );

  it('shows why the server refuses', async () => {
    const { code, err } = await browser('session', 'a/b');
    expect(storage.getSession).toHaveBeenCalledWith('a/b');
    expect(code).toBe(1);
    expect(err).toBe('Failed to fetch session: Session not found (HTTP 404)\n');
  });

  it('asks for the ID of the session', async () => {
    const { code, err } = await browser('session');
    expect(code).toBe(1);
    expect(err).toContain('Usage: secureyeoman browser session <id>');
  });

  it('refuses an unknown subcommand', async () => {
    const { code, err } = await browser('unknown-cmd');
    expect(code).toBe(1);
    expect(err).toContain('Unknown subcommand');
  });
});
