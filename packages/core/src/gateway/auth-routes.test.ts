import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { registerAuthRoutes } from './auth-routes.js';
import { AuthError } from '../security/auth.js';
import type { AuthService } from '../security/auth.js';
import { RBAC } from '../security/rbac.js';
import type { RateLimiterLike } from '../security/rate-limiter.js';

// ── Mock data ────────────────────────────────────────────────────────

const AUTH_USER = {
  userId: 'user-1',
  role: 'admin',
  permissions: ['*:*'],
  jti: 'jti-1',
  exp: Math.floor(Date.now() / 1000) + 3600,
};

const ROLE = {
  id: 'role_custom',
  name: 'custom',
  description: 'Custom role',
  permissions: [{ resource: 'chat', actions: ['read'] }],
  inheritFrom: [],
};

function makeMockAuthService(overrides?: Partial<AuthService>): AuthService {
  return {
    login: vi.fn().mockResolvedValue({ token: 'jwt-token', refreshToken: 'refresh-token' }),
    refresh: vi.fn().mockResolvedValue({ token: 'new-jwt', refreshToken: 'new-refresh' }),
    logout: vi.fn().mockResolvedValue(undefined),
    resetPassword: vi.fn().mockResolvedValue(undefined),
    createApiKey: vi.fn().mockResolvedValue({
      id: 'key-1',
      name: 'test-key',
      key: 'sk-test',
      keyPrefix: 'sck_test',
      role: 'viewer',
      createdAt: 1700000000000,
      expiresAt: null,
    }),
    listApiKeys: vi.fn().mockResolvedValue([
      {
        id: 'key-1',
        name: 'test-key',
        key_prefix: 'sck_test',
        role: 'viewer',
        created_at: 1700000000000,
        expires_at: null,
        last_used_at: null,
        revoked_at: null,
        user_id: 'user-1',
      },
    ]),
    validateToken: vi.fn().mockResolvedValue(AUTH_USER),
    revokeApiKey: vi.fn().mockResolvedValue(true),
    revokeApiKeysOf: vi.fn().mockResolvedValue(2),
    ...overrides,
  } as unknown as AuthService;
}

function makeMockRBAC(overrides?: Partial<RBAC>): RBAC {
  return {
    getAllRoles: vi.fn().mockReturnValue([ROLE]),
    getRole: vi.fn().mockReturnValue(ROLE),
    defineRole: vi.fn().mockResolvedValue(undefined),
    removeRole: vi.fn().mockResolvedValue(true),
    listUserAssignments: vi.fn().mockReturnValue([{ userId: 'user-1', roleId: 'role_custom' }]),
    assignUserRole: vi.fn().mockResolvedValue(undefined),
    revokeUserRole: vi.fn().mockResolvedValue(true),
    ...overrides,
  } as unknown as RBAC;
}

function makeMockRateLimiter(): RateLimiterLike {
  return {
    check: vi.fn().mockResolvedValue({ allowed: true, remaining: 100 }),
  } as unknown as RateLimiterLike;
}

function buildApp(
  authOverrides?: Partial<AuthService>,
  rbacOverrides?: Partial<RBAC>,
  authUser: object | false = AUTH_USER
) {
  const app = Fastify();

  // Decorate request with authUser for routes that require authentication
  app.decorateRequest('authUser', null);

  if (authUser) {
    app.addHook('preHandler', async (request) => {
      (request as any).authUser = authUser;
    });
  }

  registerAuthRoutes(app, {
    authService: makeMockAuthService(authOverrides),
    rateLimiter: makeMockRateLimiter(),
    rbac: rbacOverrides instanceof RBAC ? rbacOverrides : makeMockRBAC(rbacOverrides),
  });

  return app;
}

// ── Login ────────────────────────────────────────────────────────────

describe('POST /api/v1/auth/login', () => {
  it('returns tokens on successful login', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { password: 'test-password' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().token).toBe('jwt-token');
  });

  it('returns 400 when password missing', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns auth error status on AuthError', async () => {
    const err = new AuthError('Invalid credentials', 401);
    const app = buildApp({ login: vi.fn().mockRejectedValue(err) });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { password: 'wrong-password' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 500 on unexpected error', async () => {
    const app = buildApp({ login: vi.fn().mockRejectedValue(new Error('db error')) });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { password: 'test-password-long' },
    });
    expect(res.statusCode).toBe(500);
  });
});

// ── Refresh ──────────────────────────────────────────────────────────

describe('POST /api/v1/auth/refresh', () => {
  it('returns new tokens on valid refresh token', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: 'old-refresh-token' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().token).toBe('new-jwt');
  });

  it('returns 400 when refresh token missing', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 401 when refresh token is invalid', async () => {
    const app = buildApp({
      refresh: vi.fn().mockRejectedValue(new AuthError('Token expired', 401)),
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: 'expired' },
    });
    expect(res.statusCode).toBe(401);
  });
});

// ── Logout ───────────────────────────────────────────────────────────

describe('POST /api/v1/auth/logout', () => {
  it('logs out successfully', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/logout' });
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toContain('Logged out');
  });

  it('returns 400 when no authUser', async () => {
    const app = buildApp(undefined, undefined, false);
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/logout' });
    expect(res.statusCode).toBe(400);
  });
});

// ── Reset password ───────────────────────────────────────────────────

describe('POST /api/v1/auth/reset-password', () => {
  it('resets password successfully', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: { currentPassword: 'old-password-valid', newPassword: 'new-password-valid-long' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toContain('reset');
  });

  it('returns 400 when currentPassword missing', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: { newPassword: 'new-password-valid-long' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 when newPassword missing', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: { currentPassword: 'old-password-valid' },
    });
    expect(res.statusCode).toBe(400);
  });
});

// ── API Keys ─────────────────────────────────────────────────────────

describe('POST /api/v1/auth/api-keys', () => {
  it('creates API key and returns 201', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-keys',
      payload: { name: 'my-key', role: 'viewer' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().rawKey).toBe('sk-test');
  });

  it('returns 400 when name missing', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-keys',
      payload: { role: 'viewer' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 when role missing', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-keys',
      payload: { name: 'my-key' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('GET /api/v1/auth/api-keys', () => {
  it('returns list of API keys', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/api-keys' });
    expect(res.statusCode).toBe(200);
    expect(res.json().keys).toHaveLength(1);
  });
});

describe('POST /api/v1/auth/verify', () => {
  it('returns valid: true for valid token', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify',
      payload: { token: 'valid-token' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().valid).toBe(true);
  });

  it('does not call a token invalid when the database did not answer', async () => {
    const app = buildApp({
      validateToken: vi.fn().mockRejectedValue(new Error('connection refused')),
      validateApiKey: vi.fn().mockRejectedValue(new AuthError('Invalid API key', 401)),
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify',
      payload: { token: 'good-token' },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).not.toHaveProperty('valid');
  });

  it('returns 400 when token missing', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify',
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it('falls back to API key validation when JWT fails — allows MCP to auth with sck_ keys', async () => {
    // JWT validation fails, but API key validation succeeds
    const app = buildApp({
      validateToken: vi.fn().mockRejectedValue(new Error('not a jwt')),
      validateApiKey: vi.fn().mockResolvedValue({ ...AUTH_USER, authMethod: 'api_key' as const }),
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify',
      payload: { token: 'sck_abc123' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().valid).toBe(true);
  });

  it('returns valid: false when both JWT and API key validation fail', async () => {
    const app = buildApp({
      validateToken: vi.fn().mockRejectedValue(new AuthError('Invalid token', 401)),
      validateApiKey: vi.fn().mockRejectedValue(new AuthError('Invalid API key', 401)),
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify',
      payload: { token: 'garbage' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().valid).toBe(false);
  });
});

describe('POST /api/v1/auth/verify with a permission to check', () => {
  const ask = async (role: string, payload: Record<string, string>) => {
    const user = { ...AUTH_USER, role: role as typeof AUTH_USER.role };
    const rbac = new RBAC();
    const app = buildApp(
      { validateToken: vi.fn().mockResolvedValue(user) },
      { checkPermission: rbac.checkPermission.bind(rbac) }
    );
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify',
      payload: { token: 'valid-token', ...payload },
    });
    return res.json();
  };

  it('says whether the role may run tools, which the MCP service asks', async () => {
    const execute = { resource: 'mcp', action: 'execute' };
    expect(await ask('admin', execute)).toMatchObject({ valid: true, authorized: true });
    expect(await ask('service', execute)).toMatchObject({ valid: true, authorized: true });
    expect(await ask('viewer', execute)).toMatchObject({ valid: true, authorized: false });
  });

  it('says nothing on permissions when it is not asked', async () => {
    expect(await ask('admin', {})).not.toHaveProperty('authorized');
    expect(await ask('admin', { resource: 'mcp' })).not.toHaveProperty('authorized');
  });
});

describe('DELETE /api/v1/auth/api-keys/:id', () => {
  it('revokes API key', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/auth/api-keys/key-1' });
    expect(res.statusCode).toBe(200);
    expect(res.json().message).toContain('revoked');
  });

  it('returns 404 when key not found', async () => {
    const app = buildApp({ revokeApiKey: vi.fn().mockResolvedValue(false) });
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/auth/api-keys/missing' });
    expect(res.statusCode).toBe(404);
  });
});

// ── Roles ────────────────────────────────────────────────────────────

describe('GET /api/v1/auth/roles', () => {
  it('returns all roles', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/roles' });
    expect(res.statusCode).toBe(200);
    expect(res.json().roles).toHaveLength(1);
    expect(res.json().roles[0].isBuiltin).toBe(false);
  });

  it('marks builtin roles correctly', async () => {
    const builtinRole = { ...ROLE, id: 'role_admin', name: 'admin' };
    const app = buildApp(undefined, { getAllRoles: vi.fn().mockReturnValue([builtinRole]) });
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/roles' });
    expect(res.json().roles[0].isBuiltin).toBe(true);
  });
});

describe('POST /api/v1/auth/roles', () => {
  const create = (payload: object, rbac = new RBAC()) =>
    buildApp(undefined, rbac).inject({ method: 'POST', url: '/api/v1/auth/roles', payload });

  it('creates a role from what the dashboard sends and from what the CLI sends', async () => {
    const both = [
      [
        { resource: 'chat', action: 'read' },
        { resource: 'chat', action: 'write' },
        { resource: 'tasks', action: 'read' },
      ],
      [
        { resource: 'chat', actions: ['read', 'write'] },
        { resource: 'tasks', actions: ['read'] },
      ],
    ];
    for (const permissions of both) {
      const rbac = new RBAC();
      const res = await create({ name: 'Support Team', permissions }, rbac);
      expect(res.statusCode).toBe(201);
      expect(res.json().role).toMatchObject({
        id: 'role_support_team',
        isBuiltin: false,
        permissions: both[0],
      });
      const may = (resource: string, action: string) =>
        rbac.checkPermission('support_team', { resource, action }).granted;
      expect(may('chat', 'write')).toBe(true);
      expect(may('tasks', 'write')).toBe(false);
    }
  });

  it('refuses the name of a built-in role, which it would replace', async () => {
    const rbac = new RBAC();
    for (const name of ['Viewer', 'viewer', 'role_viewer', 'Service', 'Capture Operator']) {
      const res = await create({ name, permissions: [{ resource: '*', action: '*' }] }, rbac);
      expect(res.statusCode).toBe(403);
    }
    expect(rbac.checkPermission('viewer', { resource: 'auth', action: 'write' }).granted).toBe(
      false
    );
  });

  it('answers 409 for a role that exists', async () => {
    const rbac = new RBAC();
    const role = { name: 'Support', permissions: [{ resource: 'chat', action: 'read' }] };
    expect((await create(role, rbac)).statusCode).toBe(201);
    expect((await create(role, rbac)).statusCode).toBe(409);
  });

  it('lets nobody but an administrator change roles and who has them', async () => {
    const app = buildApp(undefined, undefined, { ...AUTH_USER, role: 'operator' });
    for (const [method, url, payload] of [
      ['POST', '/api/v1/auth/roles', { name: 'x', permissions: [] }],
      ['PUT', '/api/v1/auth/roles/role_custom', { name: 'x' }],
      ['DELETE', '/api/v1/auth/roles/role_custom', undefined],
      ['POST', '/api/v1/auth/assignments', { userId: 'u', roleId: 'role_custom' }],
      ['DELETE', '/api/v1/auth/assignments/u', undefined],
    ] as const) {
      expect((await app.inject({ method, url, payload })).statusCode, url).toBe(403);
    }
  });

  it('returns 400 when name missing', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/roles',
      payload: { permissions: [] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 when permissions missing', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/roles',
      payload: { name: 'test' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('PUT /api/v1/auth/roles/:id', () => {
  it('updates a custom role', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/auth/roles/role_custom',
      payload: { name: 'updated-custom' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('returns 403 when trying to update builtin role', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/auth/roles/role_admin',
      payload: { name: 'my-admin' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('returns 404 when role not found', async () => {
    const app = buildApp(undefined, { getRole: vi.fn().mockReturnValue(null) });
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/auth/roles/role_missing',
      payload: { name: 'missing' },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('DELETE /api/v1/auth/roles/:id', () => {
  it('deletes custom role', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/auth/roles/role_custom' });
    expect(res.statusCode).toBe(200);
  });

  it('returns 403 for builtin role', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/auth/roles/role_admin' });
    expect(res.statusCode).toBe(403);
  });

  it('returns 404 when role not found', async () => {
    const app = buildApp(undefined, { removeRole: vi.fn().mockResolvedValue(false) });
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/auth/roles/role_missing' });
    expect(res.statusCode).toBe(404);
  });
});

// ── Assignments ──────────────────────────────────────────────────────

describe('GET /api/v1/auth/assignments', () => {
  it('returns all assignments', async () => {
    const app = buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/assignments' });
    expect(res.statusCode).toBe(200);
    expect(res.json().assignments).toHaveLength(1);
  });
});

describe('POST /api/v1/auth/assignments', () => {
  it('creates assignment and returns 201', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/assignments',
      payload: { userId: 'user-1', roleId: 'role_custom' },
    });
    expect(res.statusCode).toBe(201);
  });

  it('assigns a role that is given by its name', async () => {
    const assignUserRole = vi.fn().mockResolvedValue(undefined);
    const app = buildApp(undefined, {
      getRole: vi.fn().mockReturnValue({ id: 'role_viewer', name: 'Viewer', permissions: [] }),
      assignUserRole,
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/assignments',
      payload: { userId: 'user-1', roleId: 'viewer' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().assignment.roleId).toBe('role_viewer');
    expect(assignUserRole).toHaveBeenCalledWith('user-1', 'role_viewer', expect.any(String));
  });

  it('returns 400 when userId missing', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/assignments',
      payload: { roleId: 'role_custom' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 404 when role not found', async () => {
    const app = buildApp(undefined, { getRole: vi.fn().mockReturnValue(null) });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/assignments',
      payload: { userId: 'user-1', roleId: 'role_missing' },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('DELETE /api/v1/auth/assignments/:userId', () => {
  it('revokes assignment', async () => {
    const app = buildApp();
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/v1/auth/assignments/user-1',
    });
    expect(res.statusCode).toBe(200);
    // Keys that the user has made with the role go with it
    expect(res.json().revokedKeys).toBe(2);
  });

  it('returns 404 when no assignment found', async () => {
    const app = buildApp(undefined, { revokeUserRole: vi.fn().mockResolvedValue(false) });
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/v1/auth/assignments/missing-user',
    });
    expect(res.statusCode).toBe(404);
  });
});
