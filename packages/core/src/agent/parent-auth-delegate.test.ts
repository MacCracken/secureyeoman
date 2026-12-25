import { afterEach, describe, expect, it } from 'vitest';
import { localServer, parentAuth, type LocalServer } from './__tests__/local-server.js';
import { ParentAuthDelegate } from './parent-auth-delegate.js';

let parent: LocalServer;
afterEach(async () => {
  await parent.close();
});

describe.each(['gateway', 'sy-core'] as const)('ParentAuthDelegate with the %s', (kind) => {
  const delegateTo = async (options = {}) => {
    parent = await localServer(parentAuth(kind));
    return new ParentAuthDelegate({
      parentUrl: `${parent.url}/`,
      registrationToken: 'sck_operator',
      ...options,
    });
  };

  it('knows whose API key or session token it is', async () => {
    const delegate = await delegateTo();
    expect(await delegate.validateToken('sck_viewer')).toEqual({
      userId: 'v',
      role: 'viewer',
      permissions: ['chat:read', 'brain:read'],
    });
    expect(await delegate.validateToken('a.jwt')).toMatchObject({ userId: 'admin', role: 'admin' });
  });

  it('refuses a token that the parent does not know', async () => {
    const delegate = await delegateTo();
    expect(await delegate.validateToken('sck_nope')).toBeNull();
    await delegate.validateToken('a.jwt');
    expect(await delegate.validateToken('nope')).toBeNull();
    expect(delegate.cacheSize).toBe(1);
  });

  it('asks the parent once per token until the answer is old', async () => {
    const delegate = await delegateTo();
    await delegate.validateToken('a.jwt');
    const asked = parent.requests.length;
    await delegate.validateToken('a.jwt');
    expect(parent.requests).toHaveLength(asked);
    // The gateway takes 5 requests a minute for its auth routes: one per token is enough.
    await delegate.validateToken('sck_operator');
    expect(parent.requests).toHaveLength(asked + 1);
    delegate.invalidate('a.jwt');
    await delegate.validateToken('a.jwt');
    expect(parent.requests).toHaveLength(asked + 2);

    const forgetful = await delegateTo({ cacheTtlMs: 0 });
    await forgetful.validateToken('a.jwt');
    const once = parent.requests.length;
    await forgetful.validateToken('a.jwt');
    expect(parent.requests.length).toBeGreaterThan(once);
  });

  it('forgets the oldest token when the cache is full', async () => {
    const delegate = await delegateTo({ maxCacheSize: 2 });
    for (const token of ['a.jwt', 'sck_viewer', 'sck_operator'])
      await delegate.validateToken(token);
    expect(delegate.cacheSize).toBe(2);
    delegate.clearCache();
    expect(delegate.cacheSize).toBe(0);
  });
});

it('follows a parent that is replaced by sy-core', async () => {
  let kind: 'gateway' | 'sy-core' = 'gateway';
  parent = await localServer((request) => parentAuth(kind)(request));
  const delegate = new ParentAuthDelegate({
    parentUrl: parent.url,
    registrationToken: 'sck_operator',
    cacheTtlMs: 0,
  });
  await delegate.validateToken('a.jwt');
  kind = 'sy-core';
  await expect(delegate.validateToken('a.jwt')).rejects.toThrow();
  expect(await delegate.validateToken('a.jwt')).toMatchObject({ userId: 'admin' });
});

describe('a parent that gives no verdict', () => {
  it.each(['me', 'verify'])('at /auth/%s is not taken for a refusal', async (busy) => {
    parent = await localServer(({ route }) =>
      Response.json({}, { status: route.endsWith(busy) ? 429 : 404 })
    );
    const delegate = new ParentAuthDelegate({ parentUrl: parent.url });
    await expect(delegate.validateToken('a.jwt')).rejects.toThrow('the parent answered 429');
    await parent.close();
    await expect(delegate.validateToken('a.jwt')).rejects.toThrow();
  });

  it('says what the agent lacks', async () => {
    parent = await localServer(parentAuth('gateway'));
    const delegate = new ParentAuthDelegate({
      parentUrl: parent.url,
      registrationToken: 'sck_viewer',
    });
    await expect(delegate.validateToken('sck_operator')).rejects.toThrow(
      'SECUREYEOMAN_AGENT_TOKEN'
    );
  });
});
