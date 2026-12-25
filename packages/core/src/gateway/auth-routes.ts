/**
 * Auth Routes — login, refresh, logout, API-key CRUD.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { AuthService, AuthUser } from '../security/auth.js';
import { AuthError, hasFixedRole, mayHaveKeyRole } from '../security/auth.js';
import type { RateLimiterLike } from '../security/rate-limiter.js';
import type { Role } from '@secureyeoman/shared';
import { RoleDefinitionSchema, type RoleDefinition } from '@secureyeoman/shared';
import { isBuiltinRole, roleIdFor, type RBAC } from '../security/rbac.js';
import type { TokenFederationService } from '../integrations/token-federation.js';
import { sendError, toErrorMessage } from '../utils/errors.js';

/** A permission as clients send it: the dashboard one action each, the CLI and older ones a list. */
type PermissionInput = Record<string, unknown> & { action?: unknown; actions?: unknown };

/** The permissions as they are stored, one entry with all its `actions` for each sent. */
function storedPermissions(permissions: PermissionInput[]): unknown[] {
  return permissions.map(({ action, actions, ...rest }) => ({
    ...rest,
    actions: actions ?? (typeof action === 'string' && action ? [action] : undefined),
  }));
}

/** A role as clients read it, with one `{ resource, action }` for each action, as sy-core. */
function roleJson(role: RoleDefinition) {
  return {
    ...role,
    permissions: role.permissions.flatMap(({ actions, ...rest }) =>
      actions.map((action) => ({ ...rest, action }))
    ),
    isBuiltin: isBuiltinRole(role.id),
  };
}

/**
 * Whoever may define or hand out roles can give themselves any of them, so `auth:write` (which a
 * role of the installation's own may hold) is not enough.
 */
const adminOnly: Record<string, unknown> = {
  preHandler: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.authUser?.role !== 'admin') {
      return sendError(reply, 403, 'Only an administrator can change roles and who has them');
    }
  },
};

export interface AuthRoutesOptions {
  authService: AuthService;
  rateLimiter: RateLimiterLike;
  rbac: RBAC;
  tokenFederation?: TokenFederationService;
}

export function registerAuthRoutes(app: FastifyInstance, opts: AuthRoutesOptions): void {
  const { authService, rateLimiter, rbac, tokenFederation } = opts;

  // ── POST /api/v1/auth/login ───────────────────────────────────────
  app.post(
    '/api/v1/auth/login',
    {
      config: { access: 'public' },
      schema: {
        body: {
          type: 'object',
          required: ['password'],
          additionalProperties: false,
          properties: {
            password: { type: 'string', minLength: 8 },
            rememberMe: { type: 'boolean' },
          },
        },
      },
    },
    async (
      request: FastifyRequest<{ Body: { password: string; rememberMe?: boolean } }>,
      reply: FastifyReply
    ) => {
      const { password, rememberMe } = request.body;

      try {
        // Rate-limited in there, by IP: max 5 attempts per 15 minutes (configurable via
        // SecurityConfig). A second check here would count every attempt twice.
        const result = await authService.login(password, request.ip, !!rememberMe);
        return result;
      } catch (err) {
        if (err instanceof AuthError) {
          if (err.statusCode === 429) reply.header('Retry-After', String(err.retryAfter ?? 60));
          return sendError(reply, err.statusCode, err.message);
        }
        return sendError(reply, 500, 'Internal server error');
      }
    }
  );

  // ── POST /api/v1/auth/refresh ─────────────────────────────────────
  app.post(
    '/api/v1/auth/refresh',
    {
      // The refresh token in the body is the credential: by the time it is needed the access
      // token is no longer good.
      config: { access: 'public' },
      schema: {
        body: {
          type: 'object',
          required: ['refreshToken'],
          additionalProperties: false,
          properties: {
            refreshToken: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (request: FastifyRequest<{ Body: { refreshToken: string } }>, reply: FastifyReply) => {
      // Rate-limit by IP: max 10 per minute (blocks token-stuffing loops)
      const rl = await rateLimiter.check('auth_refresh', request.ip, { ipAddress: request.ip });
      if (!rl.allowed) {
        reply.header('Retry-After', String(rl.retryAfter ?? 60));
        return sendError(reply, 429, 'Too many refresh attempts. Please try again later.');
      }

      const { refreshToken } = request.body;

      try {
        const result = await authService.refresh(refreshToken);
        return result;
      } catch (err) {
        if (err instanceof AuthError) {
          return sendError(reply, err.statusCode, err.message);
        }
        return sendError(reply, 500, 'Internal server error');
      }
    }
  );

  // ── POST /api/v1/auth/logout ──────────────────────────────────────
  app.post(
    '/api/v1/auth/logout',
    { config: { access: 'signed-in' } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.authUser;
      if (!user?.jti || !user.exp) {
        return sendError(reply, 400, 'No active JWT session');
      }

      await authService.logout(user.jti, user.userId, user.exp);
      return { message: 'Logged out' };
    }
  );

  // ── POST /api/v1/auth/reset-password ─────────────────────────────
  app.post(
    '/api/v1/auth/reset-password',
    {
      config: { access: 'signed-in' },
      schema: {
        body: {
          type: 'object',
          required: ['currentPassword', 'newPassword'],
          additionalProperties: false,
          properties: {
            currentPassword: { type: 'string', minLength: 8 },
            newPassword: { type: 'string', minLength: 12 },
          },
        },
      },
    },
    async (
      request: FastifyRequest<{ Body: { currentPassword: string; newPassword: string } }>,
      reply: FastifyReply
    ) => {
      // Rate-limit by IP: max 3 per hour (high-value credential operation)
      const rl = await rateLimiter.check('auth_reset_password', request.ip, {
        ipAddress: request.ip,
      });
      if (!rl.allowed) {
        reply.header('Retry-After', String(rl.retryAfter ?? 3600));
        return sendError(reply, 429, 'Too many password reset attempts. Please try again later.');
      }

      const { currentPassword, newPassword } = request.body;

      try {
        await authService.resetPassword(currentPassword, newPassword);
        return { message: 'Password reset successfully. All sessions have been invalidated.' };
      } catch (err) {
        if (err instanceof AuthError) {
          return sendError(reply, err.statusCode, err.message);
        }
        return sendError(reply, 500, 'Internal server error');
      }
    }
  );

  // ── POST /api/v1/auth/api-keys ────────────────────────────────────
  app.post(
    '/api/v1/auth/api-keys',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name', 'role'],
          additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1 },
            role: { type: 'string', minLength: 1 },
            expiresInDays: { type: 'number' },
          },
        },
      },
    },
    async (
      request: FastifyRequest<{
        Body: { name: string; role: Role; expiresInDays?: number };
      }>,
      reply: FastifyReply
    ) => {
      const { name, role, expiresInDays } = request.body;

      // Prevent privilege escalation: users cannot create API keys with higher privileges
      // than their own role.
      if (!mayHaveKeyRole(request.authUser?.role ?? '', role)) {
        return sendError(
          reply,
          403,
          `Cannot create API key with role '${role}': exceeds your permission level`
        );
      }

      try {
        const result = await authService.createApiKey({
          name,
          role: role,
          userId: request.authUser!.userId,
          expiresInDays,
        });
        return reply.code(201).send({
          id: result.id,
          name: result.name,
          key: result.key,
          rawKey: result.key,
          prefix: result.keyPrefix,
          role: result.role,
          createdAt: new Date(result.createdAt).toISOString(),
          expiresAt: result.expiresAt ? new Date(result.expiresAt).toISOString() : undefined,
        });
      } catch (err) {
        if (err instanceof AuthError) {
          return sendError(reply, err.statusCode, err.message);
        }
        return sendError(reply, 500, 'Internal server error');
      }
    }
  );

  // ── GET /api/v1/auth/api-keys ─────────────────────────────────────
  app.get('/api/v1/auth/api-keys', async (request: FastifyRequest) => {
    const rows = await authService.listApiKeys(request.authUser?.userId);
    const keys = rows.map((r) => ({
      id: r.id,
      name: r.name,
      prefix: r.key_prefix,
      role: r.role,
      createdAt: new Date(r.created_at).toISOString(),
      expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : undefined,
      lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : undefined,
    }));
    return { keys };
  });

  // ── POST /api/v1/auth/verify ──────────────────────────────────
  // Accepts both JWT session tokens AND long-lived API keys (sck_… prefix).
  // This allows MCP clients to authenticate with either token type.
  app.post(
    '/api/v1/auth/verify',
    {
      schema: {
        body: {
          type: 'object',
          required: ['token'],
          additionalProperties: false,
          properties: {
            token: { type: 'string', minLength: 1 },
            resource: { type: 'string', minLength: 1 },
            action: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (
      request: FastifyRequest<{ Body: { token: string; resource?: string; action?: string } }>,
      reply: FastifyReply
    ) => {
      const { token, resource, action } = request.body;

      // With `resource` and `action` the caller also asks whether the token's
      // principal may do that, as the RBAC of the REST routes would decide. The
      // MCP service runs a tool only when `authorized` is true.
      const describe = (user: AuthUser) => ({
        valid: true,
        userId: user.userId,
        role: user.role,
        permissions: user.permissions,
        ...(resource && action
          ? {
              authorized: rbac.checkPermission(user.role, { resource, action }, user.userId)
                .granted,
            }
          : {}),
      });

      // Try JWT first, then fall back to API key validation
      try {
        return describe(await authService.validateToken(token));
      } catch (jwtErr) {
        // JWT failed — try as an API key (sck_… prefix or any non-JWT token)
        try {
          return describe(await authService.validateApiKey(token));
        } catch (keyErr) {
          if (jwtErr instanceof AuthError && keyErr instanceof AuthError) return { valid: false };
          // The storage did not answer: that does not make the token invalid
          return sendError(reply, 503, 'The token could not be checked. Try again later');
        }
      }
    }
  );

  // ── DELETE /api/v1/auth/api-keys/:id ──────────────────────────────
  app.delete(
    '/api/v1/auth/api-keys/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const ok = await authService.revokeApiKey(request.params.id, request.authUser!.userId);
      if (!ok) {
        return sendError(reply, 404, 'API key not found or already revoked');
      }
      return { message: 'API key revoked' };
    }
  );

  // ── GET /api/v1/auth/roles ─────────────────────────────────────────
  app.get('/api/v1/auth/roles', async () => {
    return { roles: rbac.getAllRoles().map(roleJson) };
  });

  // ── POST /api/v1/auth/roles ────────────────────────────────────────
  app.post(
    '/api/v1/auth/roles',
    {
      ...adminOnly,
      schema: {
        body: {
          type: 'object',
          required: ['name', 'permissions'],
          additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1 },
            description: { type: 'string' },
            permissions: {
              type: 'array',
              items: {
                type: 'object',
              },
            },
            inheritFrom: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
    async (
      request: FastifyRequest<{
        Body: {
          name: string;
          description?: string;
          permissions: PermissionInput[];
          inheritFrom?: string[];
        };
      }>,
      reply: FastifyReply
    ) => {
      const { name, description, permissions, inheritFrom } = request.body;

      const id = roleIdFor(name);
      if (isBuiltinRole(id)) {
        return sendError(reply, 403, 'Cannot create a role with the name of a built-in role');
      }
      if (rbac.getRole(id)) {
        return sendError(reply, 409, `A role with the id ${id} already exists`);
      }
      const role = {
        id,
        name,
        description,
        permissions: storedPermissions(permissions),
        inheritFrom,
      };

      const parsed = RoleDefinitionSchema.safeParse(role);
      if (!parsed.success) {
        return sendError(reply, 400, 'Invalid role definition', {
          extra: { details: parsed.error.format() },
        });
      }

      try {
        await rbac.defineRole(parsed.data);
        return reply.code(201).send({ role: roleJson(parsed.data) });
      } catch (err) {
        return sendError(reply, 500, toErrorMessage(err));
      }
    }
  );

  // ── PUT /api/v1/auth/roles/:id ─────────────────────────────────────
  app.put(
    '/api/v1/auth/roles/:id',
    {
      ...adminOnly,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1 },
            description: { type: 'string' },
            permissions: {
              type: 'array',
              items: { type: 'object' },
            },
            inheritFrom: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: {
          name?: string;
          description?: string;
          permissions?: PermissionInput[];
          inheritFrom?: string[];
        };
      }>,
      reply: FastifyReply
    ) => {
      if (isBuiltinRole(request.params.id)) {
        return sendError(reply, 403, 'Cannot modify built-in roles');
      }

      const existing = rbac.getRole(request.params.id);
      if (!existing) {
        return sendError(reply, 404, 'Role not found');
      }

      const { permissions, ...changes } = request.body;
      const updated = {
        ...existing,
        ...changes,
        ...(permissions ? { permissions: storedPermissions(permissions) } : {}),
        id: existing.id, // The request may name the role instead of giving its id
      };

      const parsed = RoleDefinitionSchema.safeParse(updated);
      if (!parsed.success) {
        return sendError(reply, 400, 'Invalid role definition', {
          extra: { details: parsed.error.format() },
        });
      }

      try {
        await rbac.defineRole(parsed.data);
        return { role: roleJson(parsed.data) };
      } catch (err) {
        return sendError(reply, 500, toErrorMessage(err));
      }
    }
  );

  // ── DELETE /api/v1/auth/roles/:id ──────────────────────────────────
  app.delete(
    '/api/v1/auth/roles/:id',
    adminOnly,
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      if (isBuiltinRole(request.params.id)) {
        return sendError(reply, 403, 'Cannot delete built-in roles');
      }

      const role = rbac.getRole(request.params.id);
      if (!role || !(await rbac.removeRole(role.id))) {
        return sendError(reply, 404, 'Role not found');
      }
      return { message: 'Role deleted' };
    }
  );

  // ── GET /api/v1/auth/assignments ───────────────────────────────────
  app.get('/api/v1/auth/assignments', async () => {
    const assignments = rbac.listUserAssignments();
    return { assignments };
  });

  // ── POST /api/v1/auth/assignments ──────────────────────────────────
  app.post(
    '/api/v1/auth/assignments',
    {
      ...adminOnly,
      schema: {
        body: {
          type: 'object',
          required: ['userId', 'roleId'],
          additionalProperties: false,
          properties: {
            userId: { type: 'string', minLength: 1 },
            roleId: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (
      request: FastifyRequest<{
        Body: { userId: string; roleId: string };
      }>,
      reply: FastifyReply
    ) => {
      const { userId, roleId } = request.body;
      if (hasFixedRole(userId)) {
        return sendError(reply, 400, 'The configured administrator always has the admin role');
      }

      const role = rbac.getRole(roleId);
      if (!role) {
        return sendError(reply, 404, `Role '${roleId}' not found`);
      }

      try {
        const assignedBy = request.authUser?.userId ?? 'system';
        // The request may name the role instead of giving its id.
        await rbac.assignUserRole(userId, role.id, assignedBy);
        return reply.code(201).send({ assignment: { userId, roleId: role.id } });
      } catch (err) {
        return sendError(reply, 500, toErrorMessage(err));
      }
    }
  );

  // ── DELETE /api/v1/auth/assignments/:userId ────────────────────────
  app.delete(
    '/api/v1/auth/assignments/:userId',
    adminOnly,
    async (request: FastifyRequest<{ Params: { userId: string } }>, reply: FastifyReply) => {
      const { userId } = request.params;
      const revoked = await rbac.revokeUserRole(userId);
      if (!revoked) {
        return sendError(reply, 404, 'No active assignment for this user');
      }
      // The user goes back to the role they sign in with, and so do not keep keys with this one.
      return {
        message: 'Assignment revoked',
        revokedKeys: await authService.revokeApiKeysOf(userId),
      };
    }
  );

  // ── POST /api/v1/auth/federation/token — Issue cross-project JWT ──
  app.post(
    '/api/v1/auth/federation/token',
    async (
      request: FastifyRequest<{
        Body: {
          audience: string;
          scopes?: string[];
          ttlSeconds?: number;
          metadata?: Record<string, unknown>;
        };
      }>,
      reply: FastifyReply
    ) => {
      if (!tokenFederation) {
        return sendError(reply, 503, 'Token federation not configured');
      }
      try {
        const authUser = (request as any).authUser;
        if (!authUser) {
          return sendError(reply, 401, 'Authentication required');
        }
        const result = await tokenFederation.issueToken({
          audience: request.body.audience,
          subject: authUser.userId,
          role: authUser.role,
          scopes: request.body.scopes,
          ttlSeconds: request.body.ttlSeconds,
          metadata: request.body.metadata,
        });
        return result;
      } catch (err) {
        return sendError(reply, 400, toErrorMessage(err));
      }
    }
  );

  // ── POST /api/v1/auth/federation/verify — Verify inbound federation token ──
  app.post(
    '/api/v1/auth/federation/verify',
    async (
      request: FastifyRequest<{
        Body: { token: string; expectedAudience?: string };
      }>,
      reply: FastifyReply
    ) => {
      if (!tokenFederation) {
        return sendError(reply, 503, 'Token federation not configured');
      }
      try {
        const payload = await tokenFederation.verifyToken(
          request.body.token,
          request.body.expectedAudience
        );
        return { valid: true, payload };
      } catch (err) {
        app.log.warn({ error: toErrorMessage(err) }, 'Federation token verification failed');
        return sendError(reply, 401, 'Token verification failed');
      }
    }
  );
}
