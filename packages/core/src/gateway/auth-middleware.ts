/**
 * Auth Middleware — Fastify onRequest hooks for JWT / API-key auth and RBAC.
 */

import type { Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import type { FastifyRequest, FastifyReply } from 'fastify';
import type { AuthService, AuthUser } from '../security/auth.js';
import { AuthError } from '../security/auth.js';
import { assignedRole, type RBAC } from '../security/rbac.js';
import type { AuditChain } from '../logging/audit-chain.js';
import type { SecureLogger } from '../logging/logger.js';
import { sendError } from '../utils/errors.js';
import { resolvePermission } from './route-permissions.js';

// ── Fastify augmentation ─────────────────────────────────────────────

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthUser;
  }

  interface FastifyContextConfig {
    /**
     * Who may call an /api/ or /ws/ route apart from the permission rules. A route says it where
     * it is registered (`config: { access: 'public' }`), and nothing else decides it.
     *
     * - `public`: no login. The route needs no proof, or checks one of its own that it can not
     *   skip: a password, a signature, a token in the WebSocket handshake.
     * - `signed-in`: every signed-in user, whatever the role.
     */
    access?: 'public' | 'signed-in';
  }
}

// ROUTE_PERMISSIONS removed — see route-permissions.ts
// Permissions are now resolved via convention (prefix→resource, method→action)
// with explicit overrides for non-standard routes.
//
// To add a new route: if it follows the convention (GET=read, POST=write,
// resource derived from URL prefix), no action needed. For special cases,
// call permit() in route-permissions.ts.

// ── Helpers ──────────────────────────────────────────────────────────

function routeKey(request: FastifyRequest): string {
  // Fastify stores the route schema path (with :param placeholders) in routeOptions
  return (request.routeOptions?.url ?? request.url.split('?')[0])!;
}

/** The dashboard's own pages and files need no login, only API and WebSocket routes do. */
function needsLogin(request: FastifyRequest, path: string): boolean {
  if (!path.startsWith('/api/') && !path.startsWith('/ws/')) return false;
  return request.routeOptions?.config?.access !== 'public';
}

// ── Auth extraction hook ─────────────────────────────────────────────

export interface AuthHookOptions {
  authService: AuthService;
  logger: SecureLogger;
  rbac?: RBAC;
}

/** Only a TLS socket says whether the peer certificate was verified. */
function isTlsSocket(socket: Socket): socket is TLSSocket {
  return 'authorized' in socket && typeof socket.authorized === 'boolean';
}

export function createAuthHook(opts: AuthHookOptions) {
  return async function authHook(request: FastifyRequest, reply: FastifyReply) {
    if (!needsLogin(request, routeKey(request))) return;

    // Try client certificate (mTLS)
    const socket = request.raw.socket;
    if (isTlsSocket(socket) && socket.authorized) {
      try {
        const cert = socket.getPeerCertificate();
        const cn = Array.isArray(cert?.subject?.CN) ? cert.subject.CN[0] : cert?.subject?.CN;
        if (cn) {
          request.authUser = {
            userId: cn,
            role: (opts.rbac && assignedRole(opts.rbac, cn)) ?? 'operator',
            permissions: [],
            authMethod: 'certificate',
          };
          return;
        }
      } catch {
        // Fall through to JWT/API-key auth
      }
    }

    // Try Bearer token
    const authHeader = request.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      try {
        request.authUser = await opts.authService.validateToken(token);
        request.log = request.log.child({
          userId: request.authUser.userId,
          role: request.authUser.role,
        });
        return;
      } catch (err) {
        if (err instanceof AuthError) {
          return sendError(reply, err.statusCode, err.message);
        }
        return credentialsUnchecked(request, reply, err);
      }
    }

    // Try API key
    const apiKey = request.headers['x-api-key'] as string | undefined;
    if (apiKey) {
      try {
        request.authUser = await opts.authService.validateApiKey(apiKey);
        request.log = request.log.child({
          userId: request.authUser.userId,
          role: request.authUser.role,
        });
        return;
      } catch (err) {
        if (err instanceof AuthError) {
          return sendError(reply, err.statusCode, err.message);
        }
        return credentialsUnchecked(request, reply, err);
      }
    }

    return sendError(reply, 401, 'Missing authentication credentials');
  };
}

/**
 * The storage did not answer. That says nothing about the token, and a 401 would make the
 * client throw it away.
 */
function credentialsUnchecked(request: FastifyRequest, reply: FastifyReply, err: unknown) {
  request.log.error({ err }, 'Credentials could not be checked');
  return sendError(reply, 503, 'The credentials could not be checked. Try again later');
}

// ── RBAC enforcement hook ────────────────────────────────────────────

export interface RbacHookOptions {
  rbac: RBAC;
  auditChain: AuditChain;
  logger: SecureLogger;
}

export function createRbacHook(opts: RbacHookOptions) {
  return async function rbacHook(request: FastifyRequest, reply: FastifyReply) {
    const path = routeKey(request);
    if (!needsLogin(request, path)) return;

    const user = request.authUser;
    if (!user) {
      return sendError(reply, 401, 'Not authenticated');
    }

    if (request.routeOptions?.config?.access === 'signed-in') return;

    // Look up required permission (convention + overrides)
    const perm = resolvePermission(path, request.method);

    if (!perm) {
      // Unmapped route — admin only (default-deny)
      if (user.role !== 'admin') {
        await auditDenial(opts, user, path, request.method);
        return sendError(reply, 403, 'Forbidden');
      }
      return;
    }

    const result = opts.rbac.checkPermission(
      user.role,
      {
        resource: perm.resource,
        action: perm.action,
      },
      user.userId
    );

    if (!result.granted) {
      await auditDenial(opts, user, path, request.method);
      return sendError(reply, 403, 'Forbidden');
    }
  };
}

async function auditDenial(
  opts: RbacHookOptions,
  user: AuthUser,
  path: string,
  method: string
): Promise<void> {
  try {
    await opts.auditChain.record({
      event: 'permission_denied',
      level: 'warn',
      message: `RBAC denied ${method} ${path}`,
      userId: user.userId,
      metadata: { role: user.role, path, method },
    });
  } catch {
    opts.logger.error('Failed to audit RBAC denial');
  }
}
