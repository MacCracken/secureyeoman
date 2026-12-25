/**
 * Role-Based Access Control (RBAC) for SecureYeoman
 *
 * Security considerations:
 * - Deny by default - all permissions must be explicitly granted
 * - Role hierarchy with inheritance
 * - Permission caching for performance
 * - Audit logging of all permission checks
 */

import { getLogger, createNoopLogger, type SecureLogger } from '../logging/logger.js';
import { RoleSchema, type Permission, type Role, type RoleDefinition } from '@secureyeoman/shared';
import type { RBACStorage } from './rbac-storage.js';
import { CLASSIFICATION_RANK, type ClassificationLevel } from './dlp/types.js';

// Default role definitions
const DEFAULT_ROLES: RoleDefinition[] = [
  {
    id: 'role_admin',
    name: 'Administrator',
    description: 'Full system access',
    permissions: [{ resource: '*', actions: ['*'] }],
  },
  {
    id: 'role_operator',
    name: 'Operator',
    description: 'Can manage tasks and integrations',
    permissions: [
      { resource: 'tasks', actions: ['read', 'write', 'execute', 'cancel'] },
      { resource: 'integrations', actions: ['read', 'write', 'delete', 'test'] },
      { resource: 'metrics', actions: ['read'] },
      { resource: 'logs', actions: ['read'] },
      { resource: 'reports', actions: ['read', 'write'] },
      { resource: 'soul', actions: ['read', 'write'] },
      { resource: 'spirit', actions: ['read', 'write'] },
      { resource: 'brain', actions: ['read', 'write'] },
      { resource: 'comms', actions: ['read', 'write'] },
      { resource: 'model', actions: ['read', 'write'] },
      { resource: 'mcp', actions: ['read', 'write', 'execute'] },
      { resource: 'dashboards', actions: ['read', 'write'] },
      { resource: 'workspaces', actions: ['read', 'write'] },
      { resource: 'experiments', actions: ['read', 'write'] },
      { resource: 'marketplace', actions: ['read', 'write'] },
      { resource: 'multimodal', actions: ['read', 'write'] },
      { resource: 'chat', actions: ['read', 'write', 'execute'] },
      { resource: 'execution', actions: ['read', 'write', 'execute'] },
      { resource: 'agents', actions: ['read', 'write'] },
      { resource: 'proactive', actions: ['read', 'write'] },
      { resource: 'browser', actions: ['read', 'write'] },
      { resource: 'extensions', actions: ['read', 'write'] },
      { resource: 'auth', actions: ['read'] },
      { resource: 'responsible_ai', actions: ['read', 'write'] },
      // Voice permissions
      { resource: 'voice', actions: ['listen', 'tts'] },
      // Capture permissions with time limits (5 minutes max)
      {
        resource: 'capture.screen',
        actions: ['capture', 'configure', 'review'],
        conditions: [{ field: 'duration', operator: 'lte', value: 300 }],
      },
      {
        resource: 'capture.camera',
        actions: ['capture'],
        conditions: [{ field: 'duration', operator: 'lte', value: 60 }],
      },
    ],
  },
  {
    id: 'role_auditor',
    name: 'Auditor',
    description: 'Read-only access to logs and audit trail',
    permissions: [
      { resource: 'logs', actions: ['read', 'export'] },
      { resource: 'audit', actions: ['read', 'export', 'verify'] },
      { resource: 'metrics', actions: ['read'] },
      { resource: 'security_events', actions: ['read'] },
      { resource: 'reports', actions: ['read', 'write'] },
      { resource: 'tasks', actions: ['read'] },
      { resource: 'execution', actions: ['read'] },
      { resource: 'agents', actions: ['read'] },
      { resource: 'proactive', actions: ['read'] },
      { resource: 'browser', actions: ['read'] },
      // Review captured data for compliance
      { resource: 'capture.screen', actions: ['review'] },
      { resource: 'capture.camera', actions: ['review'] },
      { resource: 'responsible_ai', actions: ['read'] },
    ],
  },
  {
    id: 'role_service',
    name: 'Service',
    description: 'Internal service-to-service access with least-privilege permissions',
    permissions: [
      { resource: 'auth', actions: ['read'] },
      { resource: 'mcp', actions: ['execute', 'read', 'write'] },
      { resource: 'brain', actions: ['read', 'write'] },
      { resource: 'soul', actions: ['read'] },
      { resource: 'internal', actions: ['read'] },
      { resource: 'integrations', actions: ['read', 'write'] },
    ],
  },
  {
    id: 'role_viewer',
    name: 'Viewer',
    description: 'Read-only access to metrics and tasks',
    permissions: [
      { resource: 'metrics', actions: ['read'] },
      { resource: 'tasks', actions: ['read'] },
      { resource: 'integrations', actions: ['read'] },
      { resource: 'soul', actions: ['read'] },
      { resource: 'spirit', actions: ['read'] },
      { resource: 'brain', actions: ['read'] },
      { resource: 'model', actions: ['read'] },
      { resource: 'mcp', actions: ['read'] },
      { resource: 'marketplace', actions: ['read'] },
      { resource: 'dashboards', actions: ['read'] },
      { resource: 'workspaces', actions: ['read'] },
      { resource: 'reports', actions: ['read'] },
      { resource: 'chat', actions: ['read'] },
      // No capture permissions - deny by default
    ],
  },
];

/**
 * Extended role definitions including capture-specific roles
 * @see ADR 015: RBAC Permissions for Capture
 */
export const CAPTURE_ROLES: RoleDefinition[] = [
  {
    id: 'role_capture_operator',
    name: 'Capture Operator',
    description: 'Can perform screen capture with extended time limits',
    permissions: [
      {
        resource: 'capture.screen',
        actions: ['capture', 'stream', 'configure', 'review'],
        conditions: [{ field: 'duration', operator: 'lte', value: 1800 }], // 30 min
      },
      {
        resource: 'capture.camera',
        actions: ['capture', 'stream'],
        conditions: [{ field: 'duration', operator: 'lte', value: 300 }], // 5 min
      },
      {
        resource: 'capture.clipboard',
        actions: ['capture'],
      },
    ],
    inheritFrom: ['role_operator'], // Inherits all operator permissions
  },
  {
    id: 'role_security_auditor',
    name: 'Security Auditor',
    description: 'Can review captured data and security audit logs',
    permissions: [
      { resource: 'capture.screen', actions: ['review'] },
      { resource: 'capture.camera', actions: ['review'] },
      { resource: 'capture.clipboard', actions: ['review'] },
      { resource: 'audit', actions: ['read', 'verify', 'export'] },
      { resource: 'security_events', actions: ['read', 'export'] },
      { resource: 'logs', actions: ['read', 'export'] },
    ],
  },
];

/**
 * Voice permissions for hands-free interaction
 * @see ADR 019: Voice Wake Architecture
 */
export const VOICE_PERMISSIONS = {
  'voice:listen': { description: 'Use speech-to-text for voice input' },
  'voice:wake': { description: 'Enable always-on voice wake listening' },
  'voice:ptt': { description: 'Use push-to-talk voice capture' },
  'voice:talk': { description: 'Use continuous talk mode' },
  'voice:tts': { description: 'Use text-to-speech for responses' },
} as const;

export type VoicePermission = keyof typeof VOICE_PERMISSIONS;

/**
 * Extended role definitions for voice operators
 */
export const VOICE_ROLES: RoleDefinition[] = [
  {
    id: 'role_voice_operator',
    name: 'Voice Operator',
    description: 'Can use all voice features including wake and talk mode',
    permissions: [{ resource: 'voice', actions: ['listen', 'tts', 'wake', 'ptt', 'talk'] }],
    inheritFrom: ['role_operator'],
  },
];

const BUILTIN_ROLES = [...DEFAULT_ROLES, ...CAPTURE_ROLES, ...VOICE_ROLES];
const BUILTIN_ROLE_IDS = new Set(BUILTIN_ROLES.map((role) => role.id));

/** The id of a role that is given by name or id: `role_viewer` for `Viewer` and `viewer`. */
export function roleIdFor(nameOrId: string): string {
  const slug = nameOrId
    .replace(/^role_/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_');
  return `role_${slug}`;
}

/** Whether a role, given by name or id, is one of those that are defined here and stay so. */
export function isBuiltinRole(nameOrId: string): boolean {
  return BUILTIN_ROLE_IDS.has(roleIdFor(nameOrId));
}

/** The role an administrator gave a user, in the form a token names it, if there is one. */
export function assignedRole(rbac: Pick<RBAC, 'getUserRole'>, userId: string): Role | undefined {
  const id = rbac.getUserRole(userId);
  const role = RoleSchema.safeParse(id?.replace(/^role_/, ''));
  // The id of a role of the installation's own is no `Role`, but is accepted wherever one is.
  return role.success ? role.data : (id as Role | undefined);
}

export interface PermissionCheck {
  resource: string;
  action: string;
  context?: Record<string, unknown>;
}

export interface PermissionResult {
  granted: boolean;
  reason?: string;
  matchedPermission?: Permission;
}

export class RBAC {
  private readonly roles = new Map<string, RoleDefinition>();
  private readonly permissionCache = new Map<string, boolean>();
  private readonly cacheMaxSize = 1000;
  private logger: SecureLogger | null = null;

  /**
   * Optional persistent storage backend for role definitions and user-role
   * assignments.  When provided, role mutations (defineRole / removeRole)
   * and user assignment operations are automatically persisted to SQLite so
   * they survive process restarts.
   *
   * When null (the default for backwards compatibility and testing), the
   * RBAC system operates entirely in-memory as before.
   */
  private storage: RBACStorage | null = null;

  /**
   * In-memory map of userId → roleId for user-role assignments.
   * Populated from persistent storage at construction time (if available)
   * and kept in sync on every assign/revoke call.
   */
  private readonly userRoles = new Map<string, string>();

  /**
   * Create a new RBAC instance.
   *
   * @param storage — Optional RBACStorage for persistence.  When provided,
   *   persisted custom role definitions are loaded by loadFromStorage() and
   *   added to the built-in ones.
   *   User-role assignments are also loaded into memory for fast lookups.
   */
  constructor(storage?: RBACStorage) {
    for (const role of BUILTIN_ROLES) {
      this.roles.set(role.id, role);
    }

    if (storage) {
      this.storage = storage;
    }
  }

  /**
   * Load persisted role definitions and user-role assignments from storage.
   *
   * Must be called after construction when a storage backend is provided.
   * This is separated from the constructor because the storage methods are
   * now async (PostgreSQL-backed).
   */
  async loadFromStorage(): Promise<void> {
    if (!this.storage) return;

    // Add the persisted custom roles. One under the id or name of a built-in role was stored
    // by mistake, when the API still let a new role replace it.
    const persistedRoles = await this.storage.getAllRoleDefinitions();
    for (const role of persistedRoles) {
      if (isBuiltinRole(role.id)) {
        this.getLogger().warn(
          { roleId: role.id },
          'A stored role has the id of a built-in role and is ignored'
        );
        continue;
      }
      this.roles.set(role.id, role);
    }

    // Load active user-role assignments into the in-memory map.
    const assignments = await this.storage.listActiveAssignments();
    for (const assignment of assignments) {
      this.userRoles.set(assignment.userId, assignment.roleId);
    }

    // Invalidate permission cache — persisted roles may differ from defaults
    this.clearCache();
  }

  private getLogger(): SecureLogger {
    if (!this.logger) {
      try {
        this.logger = getLogger().child({ component: 'RBAC' });
      } catch {
        return createNoopLogger();
      }
    }
    return this.logger;
  }

  /**
   * Add or update a role definition.
   *
   * When persistent storage is configured, the role is also written to
   * SQLite so it survives process restarts.  The in-memory permission
   * cache is invalidated because the new/updated role may change the
   * outcome of cached permission checks.
   *
   * @throws Error for the id or name of a built-in role: everyone who has it
   *   would get other rights.
   */
  async defineRole(role: RoleDefinition): Promise<void> {
    if (isBuiltinRole(role.id)) {
      throw new Error(`Cannot replace the built-in role ${role.id}`);
    }
    this.roles.set(role.id, role);
    this.clearCache(); // Invalidate cache on role change

    // Persist to storage when available.
    if (this.storage) {
      await this.storage.saveRoleDefinition(role);
    }

    this.getLogger().info({ roleId: role.id, roleName: role.name }, 'Role defined');
  }

  /**
   * Remove a role definition.
   *
   * When persistent storage is configured, the role is also deleted from
   * SQLite.  Note: this does NOT automatically revoke user assignments
   * referencing this role — the application layer should handle that to
   * avoid dangling references.
   *
   * @returns false if there is no such role or it is a built-in one.
   */
  async removeRole(roleId: string): Promise<boolean> {
    if (isBuiltinRole(roleId)) return false;
    const removed = this.roles.delete(roleId);
    if (removed) {
      this.clearCache();

      // Remove from persistent storage as well.
      if (this.storage) {
        await this.storage.deleteRoleDefinition(roleId);
      }

      this.getLogger().info({ roleId }, 'Role removed');
    }
    return removed;
  }

  /**
   * Get a role definition by ID or name
   */
  getRole(roleIdOrName: string): RoleDefinition | undefined {
    // Try by ID first
    let role = this.roles.get(roleIdOrName);

    if (!role) {
      // Try by name (convert to role_name format)
      const roleId = `role_${roleIdOrName.toLowerCase()}`;
      role = this.roles.get(roleId);
    }

    return role;
  }

  /**
   * Check if a role has permission for an action on a resource
   */
  checkPermission(roleIdOrName: string, check: PermissionCheck, userId?: string): PermissionResult {
    // Validate role name
    const roleParseResult = RoleSchema.safeParse(roleIdOrName.toLowerCase());
    const normalizedRole = roleParseResult.success ? roleIdOrName.toLowerCase() : roleIdOrName;

    // Check cache first. Conditions on a permission look at the context, so an answer for one
    // context says nothing about another: a check with a context is always made.
    const cacheKey = check.context
      ? undefined
      : `${normalizedRole}:${check.resource}:${check.action}`;
    const cached = cacheKey === undefined ? undefined : this.permissionCache.get(cacheKey);

    if (cacheKey !== undefined && cached !== undefined) {
      // Move to end for LRU eviction (Map preserves insertion order)
      this.permissionCache.delete(cacheKey);
      this.permissionCache.set(cacheKey, cached);
      return {
        granted: cached,
        reason: cached ? 'Cached grant' : 'Cached denial',
      };
    }

    // Get role definition
    const role = this.getRole(normalizedRole);

    if (!role) {
      this.logPermissionCheck(userId, check, false, 'Role not found');
      return {
        granted: false,
        reason: `Role not found: ${normalizedRole}`,
      };
    }

    // Check permissions
    const result = this.checkRolePermissions(role, check);

    // Cache the result
    if (cacheKey !== undefined) this.cacheResult(cacheKey, result.granted);

    // Log the check
    this.logPermissionCheck(userId, check, result.granted, result.reason);

    return result;
  }

  /**
   * Check permissions for a role (including inherited)
   */
  private checkRolePermissions(
    role: RoleDefinition,
    check: PermissionCheck,
    visited = new Set<string>()
  ): PermissionResult {
    // Prevent circular inheritance
    if (visited.has(role.id)) {
      return {
        granted: false,
        reason: 'Circular role inheritance detected',
      };
    }
    visited.add(role.id);

    // Check direct permissions
    for (const permission of role.permissions) {
      if (this.matchesPermission(permission, check)) {
        return {
          granted: true,
          reason: `Matched permission on ${permission.resource}`,
          matchedPermission: permission,
        };
      }
    }

    // Check inherited roles
    if (role.inheritFrom) {
      for (const inheritedRoleId of role.inheritFrom) {
        const inheritedRole = this.roles.get(inheritedRoleId);
        if (inheritedRole) {
          const result = this.checkRolePermissions(inheritedRole, check, visited);
          if (result.granted) {
            return {
              ...result,
              reason: `Inherited from ${inheritedRole.name}: ${result.reason ?? 'granted'}`,
            };
          }
        }
      }
    }

    // Default deny
    return {
      granted: false,
      reason: 'No matching permission found',
    };
  }

  /**
   * Check if a permission matches a check
   */
  private matchesPermission(permission: Permission, check: PermissionCheck): boolean {
    // Check resource match (supports wildcards)
    const resourceMatch =
      permission.resource === '*' ||
      permission.resource === check.resource ||
      (permission.resource.endsWith('*') &&
        check.resource.startsWith(permission.resource.slice(0, -1)));

    if (!resourceMatch) {
      return false;
    }

    // Check action match (supports wildcards)
    const actionMatch =
      permission.actions.includes('*') || permission.actions.includes(check.action);

    if (!actionMatch) {
      return false;
    }

    // Check conditions if present
    if (permission.conditions && check.context) {
      for (const condition of permission.conditions) {
        const value = check.context[condition.field];
        // Skip conditions without a value defined
        if (condition.value === undefined) {
          continue;
        }
        if (!this.evaluateCondition({ ...condition, value: condition.value }, value)) {
          return false;
        }
      }
    }

    return true;
  }

  /**
   * Evaluate a permission condition.
   *
   * When `condition.field === 'classification'`, values are compared using
   * the ordinal ranking from `CLASSIFICATION_RANK` (public < internal <
   * confidential < restricted) instead of raw numeric/string comparison.
   */
  private evaluateCondition(
    condition: { field: string; operator: string; value: unknown },
    actualValue: unknown
  ): boolean {
    // Classification-aware comparison using ordinal ranking
    if (condition.field === 'classification') {
      return this.evaluateClassificationCondition(condition.operator, condition.value, actualValue);
    }

    switch (condition.operator) {
      case 'eq':
        return actualValue === condition.value;
      case 'neq':
        return actualValue !== condition.value;
      case 'in':
        return Array.isArray(condition.value) && condition.value.includes(actualValue);
      case 'nin':
        return Array.isArray(condition.value) && !condition.value.includes(actualValue);
      case 'gt':
        return (
          typeof actualValue === 'number' &&
          typeof condition.value === 'number' &&
          actualValue > condition.value
        );
      case 'gte':
        return (
          typeof actualValue === 'number' &&
          typeof condition.value === 'number' &&
          actualValue >= condition.value
        );
      case 'lt':
        return (
          typeof actualValue === 'number' &&
          typeof condition.value === 'number' &&
          actualValue < condition.value
        );
      case 'lte':
        return (
          typeof actualValue === 'number' &&
          typeof condition.value === 'number' &&
          actualValue <= condition.value
        );
      default:
        return false;
    }
  }

  /**
   * Compare classification levels using ordinal ranking.
   *
   * Both `conditionValue` and `actualValue` must be valid ClassificationLevel
   * strings.  Returns false if either is unrecognised.
   */
  private evaluateClassificationCondition(
    operator: string,
    conditionValue: unknown,
    actualValue: unknown
  ): boolean {
    if (typeof conditionValue !== 'string' || typeof actualValue !== 'string') {
      return false;
    }
    const condRank = CLASSIFICATION_RANK[conditionValue as ClassificationLevel];
    const actRank = CLASSIFICATION_RANK[actualValue as ClassificationLevel];
    if (condRank === undefined || actRank === undefined) {
      return false;
    }
    switch (operator) {
      case 'eq':
        return actRank === condRank;
      case 'neq':
        return actRank !== condRank;
      case 'gt':
        return actRank > condRank;
      case 'gte':
        return actRank >= condRank;
      case 'lt':
        return actRank < condRank;
      case 'lte':
        return actRank <= condRank;
      default:
        return false;
    }
  }

  /**
   * Cache a permission result
   */
  private cacheResult(key: string, granted: boolean): void {
    // Evict oldest entries if cache is full
    if (this.permissionCache.size >= this.cacheMaxSize) {
      const firstKey = this.permissionCache.keys().next().value;
      if (firstKey) {
        this.permissionCache.delete(firstKey);
      }
    }

    this.permissionCache.set(key, granted);
  }

  /**
   * Clear the permission cache
   */
  clearCache(): void {
    this.permissionCache.clear();
  }

  /**
   * Log a permission check for audit
   */
  private logPermissionCheck(
    userId: string | undefined,
    check: PermissionCheck,
    granted: boolean,
    reason?: string
  ): void {
    const logLevel = granted ? 'debug' : 'info';
    this.getLogger()[logLevel]('Permission check', {
      userId,
      resource: check.resource,
      action: check.action,
      granted,
      reason,
    });
  }

  /**
   * Get all defined roles
   */
  getAllRoles(): RoleDefinition[] {
    return Array.from(this.roles.values());
  }

  /**
   * Require permission (throws if denied)
   */
  requirePermission(roleIdOrName: string, check: PermissionCheck, userId?: string): void {
    const result = this.checkPermission(roleIdOrName, check, userId);

    if (!result.granted) {
      throw new PermissionDeniedError(check.resource, check.action, result.reason);
    }
  }

  // ── User-role assignment methods ────────────────────────────────────

  /**
   * Assign a role to a user.
   *
   * Updates the in-memory map immediately for instant effect on subsequent
   * permission checks, and persists to SQLite when storage is available so
   * the assignment survives restarts.
   *
   * If the user already has a role, the old assignment is automatically
   * revoked and replaced with the new one (both in memory and on disk).
   *
   * @param userId     — The user to assign the role to.
   * @param roleId     — The role ID to assign (e.g. "role_operator").
   * @param assignedBy — Who is performing the assignment (for audit trail).
   * @throws Error if the roleId doesn't refer to a known role definition.
   */
  async assignUserRole(userId: string, roleId: string, assignedBy: string): Promise<void> {
    // Validate that the role actually exists before assigning it.
    const role = this.roles.get(roleId);
    if (!role) {
      throw new Error(`Cannot assign unknown role: ${roleId}`);
    }

    // Update in-memory map for immediate effect.
    this.userRoles.set(userId, roleId);

    // Invalidate permission cache because this user's effective permissions
    // may have changed.
    this.clearCache();

    // Persist to storage when available.
    if (this.storage) {
      await this.storage.assignRole(userId, roleId, assignedBy);
    }

    this.getLogger().info({ userId, roleId, assignedBy }, 'User role assigned');
  }

  /**
   * Revoke the active role assignment for a user.
   *
   * Removes the mapping from the in-memory map and soft-deletes the
   * assignment in SQLite (sets revoked_at) when storage is available.
   *
   * @returns true if the user had an active role that was revoked.
   */
  async revokeUserRole(userId: string): Promise<boolean> {
    const had = this.userRoles.delete(userId);

    if (had) {
      this.clearCache();

      if (this.storage) {
        await this.storage.revokeRole(userId);
      }

      this.getLogger().info({ userId }, 'User role revoked');
    }

    return had;
  }

  /**
   * Get the currently assigned role for a user.
   *
   * Reads from the in-memory map (O(1) lookup) — the map is populated
   * from SQLite at construction time and kept in sync by assign/revoke.
   *
   * @returns The role ID string, or undefined if the user has no assignment.
   */
  getUserRole(userId: string): string | undefined {
    return this.userRoles.get(userId);
  }

  /**
   * List all active user-role assignments.
   *
   * Returns an array of {userId, roleId} pairs for all users who currently
   * have an active role assignment.  Useful for admin dashboards and bulk
   * operations.
   */
  listUserAssignments(): { userId: string; roleId: string }[] {
    return Array.from(this.userRoles.entries()).map(([userId, roleId]) => ({
      userId,
      roleId,
    }));
  }

  /**
   * Get the full role assignment history for a user (requires storage).
   *
   * Includes both active and revoked assignments, ordered newest first.
   * Returns an empty array when no persistent storage is configured.
   */
  async getUserRoleHistory(userId: string): Promise<
    {
      roleId: string;
      assignedBy: string;
      assignedAt: number;
      revokedAt: number | null;
    }[]
  > {
    if (!this.storage) {
      return [];
    }

    const history = await this.storage.getAssignmentHistory(userId);
    return history.map((row) => ({
      roleId: row.role_id,
      assignedBy: row.assigned_by,
      assignedAt: row.assigned_at,
      revokedAt: row.revoked_at,
    }));
  }
}

/**
 * Error thrown when permission is denied
 */
export class PermissionDeniedError extends Error {
  public readonly resource: string;
  public readonly action: string;
  public readonly reason?: string;

  constructor(resource: string, action: string, reason?: string) {
    super(`Permission denied: ${action} on ${resource}${reason ? ` (${reason})` : ''}`);
    this.name = 'PermissionDeniedError';
    this.resource = resource;
    this.action = action;
    this.reason = reason;
  }
}

// Singleton instance
let rbacInstance: RBAC | null = null;

/**
 * Get the global RBAC instance.
 *
 * Creates a new in-memory-only instance on first call if none has been
 * initialised yet.  Prefer calling initializeRBAC() at startup to
 * configure persistent storage.
 */
export function getRBAC(): RBAC {
  rbacInstance ??= new RBAC();
  return rbacInstance;
}

/**
 * Initialize RBAC with custom configuration and optional persistent storage.
 *
 * Replaces the global singleton with a new instance.  When a storage
 * backend is provided, persisted custom roles and user-role assignments
 * are loaded automatically from SQLite on construction.
 *
 * @param customRoles — Additional role definitions to register on startup.
 * @param storage     — Optional RBACStorage for SQLite-backed persistence.
 *                      When omitted, the RBAC system operates in-memory only
 *                      (backwards compatible with the previous behaviour).
 */
export async function initializeRBAC(
  customRoles?: RoleDefinition[],
  storage?: RBACStorage
): Promise<RBAC> {
  rbacInstance = new RBAC(storage);

  // Load persisted roles and assignments from storage (async).
  await rbacInstance.loadFromStorage();

  if (customRoles) {
    for (const role of customRoles) {
      await rbacInstance.defineRole(role);
    }
  }

  return rbacInstance;
}
