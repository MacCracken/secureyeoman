// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Client = typeof import('./client');

/** One browser tab: its own copy of the module, over the localStorage that all tabs share. */
async function openTab(): Promise<Client> {
  vi.resetModules();
  return import('./client');
}

const IN_AN_HOUR = Date.now() / 1000 + 3600;

const jwt = (sub: string, id: number, exp = IN_AN_HOUR) =>
  `h.${btoa(JSON.stringify({ sub, exp, id }))}.s`;

/** The refresh route: a token works once, for one of `users`. */
function stubServer({ delayFirstAnswer = 0 } = {}) {
  let issued = 0;
  const valid = new Map<string, string>();
  const issue = (sub: string, exp?: number) => {
    const tokens = { accessToken: jwt(sub, ++issued, exp), refreshToken: jwt(sub, ++issued) };
    valid.set(tokens.refreshToken, sub);
    return tokens;
  };
  const refreshes: string[] = [];
  const revoked: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const { refreshToken } = JSON.parse(init.body as string) as { refreshToken: string };
      if (url === '/api/v1/auth/logout') {
        revoked.push(refreshToken);
        return Response.json({ message: 'Logged out' });
      }
      refreshes.push(refreshToken);
      const sub = valid.get(refreshToken);
      if (!sub) return Response.json({ error: 'Invalid refresh token' }, { status: 401 });
      valid.delete(refreshToken);
      const tokens = issue(sub);
      if (refreshes.length === 1 && delayFirstAnswer) {
        await new Promise((resolve) => setTimeout(resolve, delayFirstAnswer));
      }
      return Response.json(tokens);
    })
  );
  return { issue, refreshes, revoked };
}

/** Web Locks between the tabs of this test: one holder at a time, the others wait. */
function stubLocks() {
  let last: Promise<unknown> = Promise.resolve();
  vi.stubGlobal('navigator', {
    ...navigator,
    locks: {
      request: (_name: string, run: () => Promise<unknown>) => (last = last.then(run, run)),
    },
  });
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a session open in two tabs', () => {
  it('goes on in the tab whose refresh token the other one has used up', async () => {
    const server = stubServer();
    const a = await openTab();
    const { accessToken, refreshToken } = server.issue('admin');
    a.setAuthTokens(accessToken, refreshToken);
    const b = await openTab();
    expect(b.getRefreshToken()).toBe(refreshToken);
    expect(b.getAccessToken()).toBe(accessToken);

    expect(await a.refreshSession()).toBe(true);
    const onAuthFailure = vi.fn();
    b.setOnAuthFailure(onAuthFailure);
    expect(await b.refreshSession()).toBe(true);
    expect(b.getAccessToken()).toBe(a.getAccessToken());
    expect(b.getAccessToken()).not.toBe(accessToken);
    expect(server.refreshes).toEqual([refreshToken]);
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it.each([
    ['with locks, one after the other', true, 1],
    ['without locks, at the price of a refused request', false, 2],
  ])('is renewed by both at once: %s', async (_how, withLocks, requests) => {
    if (withLocks) stubLocks();
    const server = stubServer({ delayFirstAnswer: 100 });
    const a = await openTab();
    const { accessToken, refreshToken } = server.issue('admin');
    a.setAuthTokens(accessToken, refreshToken);
    const b = await openTab();
    b.getAccessToken();
    b.getRefreshToken();

    expect(await Promise.all([a.refreshSession(), b.refreshSession()])).toEqual([true, true]);
    expect(server.refreshes).toHaveLength(requests);
    expect(b.getRefreshToken()).toBe(a.getRefreshToken());
    expect(localStorage.getItem('refreshToken')).toBe(a.getRefreshToken());
  });

  it('renews the tokens of the other tab when those have expired too', async () => {
    const server = stubServer();
    const a = await openTab();
    const first = server.issue('admin');
    a.setAuthTokens(first.accessToken, first.refreshToken);
    const b = await openTab();
    b.getAccessToken();
    const expired = server.issue('admin', 1);
    a.setAuthTokens(expired.accessToken, expired.refreshToken);

    expect(await b.refreshSession()).toBe(true);
    expect(server.refreshes).toEqual([expired.refreshToken]);
  });

  it('goes on beside the session of another user, whose tokens stay stored', async () => {
    const server = stubServer();
    const a = await openTab();
    const alice = server.issue('alice');
    a.setAuthTokens(alice.accessToken, alice.refreshToken);
    const b = await openTab();
    b.getAccessToken();
    const bob = server.issue('bob');
    a.setAuthTokens(bob.accessToken, bob.refreshToken);

    expect(await b.refreshSession()).toBe(true);
    expect(server.refreshes).toEqual([alice.refreshToken]);
    expect(b.getAccessToken()).not.toBe(alice.accessToken);
    expect(atob(b.getAccessToken()!.split('.')[1])).toContain('alice');
    expect(localStorage.getItem('accessToken')).toBe(bob.accessToken);
    expect(localStorage.getItem('refreshToken')).toBe(bob.refreshToken);
  });

  it('ends without ending the session of another user', async () => {
    const server = stubServer();
    const a = await openTab();
    a.setAuthTokens(jwt('alice', 1), jwt('alice', 2));
    const b = await openTab();
    b.getAccessToken();
    const c = await openTab();
    c.getAccessToken();
    const bob = server.issue('bob');
    a.setAuthTokens(bob.accessToken, bob.refreshToken);

    const onAuthFailure = vi.fn();
    b.setOnAuthFailure(onAuthFailure);
    expect(await b.refreshSession()).toBe(false);
    expect(onAuthFailure).toHaveBeenCalledTimes(1);
    await c.logout();
    expect(server.revoked).toEqual([jwt('alice', 2)]);
    expect(localStorage.getItem('refreshToken')).toBe(bob.refreshToken);
  });

  it('is ended by a logout in either tab, with the tokens it has by then', async () => {
    const server = stubServer();
    const a = await openTab();
    const first = server.issue('admin');
    a.setAuthTokens(first.accessToken, first.refreshToken);
    const b = await openTab();
    b.getAccessToken();
    b.getRefreshToken();
    await a.refreshSession();

    await b.logout();
    expect(server.revoked).toEqual([a.getRefreshToken()]);
    expect(localStorage.getItem('refreshToken')).toBeNull();
  });
});
