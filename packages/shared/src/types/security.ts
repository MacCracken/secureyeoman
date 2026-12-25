/**
 * Security Types for SecureYeoman
 *
 * Security considerations:
 * - All security events are immutable once created
 * - Severity levels are strictly typed
 * - Audit entries include chain integrity fields
 */

import { z } from 'zod';
import { partialWithoutDefaults } from './deep-partial.js';
import { IpAddressSchema } from './ip-address.js';

// Severity levels for security events
export const Severity = {
  INFO: 'info',
  WARN: 'warn',
  ERROR: 'error',
  CRITICAL: 'critical',
} as const;

export type Severity = (typeof Severity)[keyof typeof Severity];

export const SeveritySchema = z.enum(['info', 'warn', 'error', 'critical']);

// Security event types
export const SecurityEventType = {
  AUTH_SUCCESS: 'auth_success',
  AUTH_FAILURE: 'auth_failure',
  RATE_LIMIT: 'rate_limit',
  INJECTION_ATTEMPT: 'injection_attempt',
  PERMISSION_DENIED: 'permission_denied',
  ANOMALY: 'anomaly',
  SANDBOX_VIOLATION: 'sandbox_violation',
  CONFIG_CHANGE: 'config_change',
  SECRET_ACCESS: 'secret_access',
  ARTIFACT_QUARANTINED: 'artifact_quarantined',
  ARTIFACT_BLOCKED: 'artifact_blocked',
  ARTIFACT_RELEASED: 'artifact_released',
  THREAT_DETECTED: 'threat_detected',
  ESCALATION_TRIGGERED: 'escalation_triggered',
  OFFENDER_TRACKED: 'offender_tracked',
} as const;

export type SecurityEventType = (typeof SecurityEventType)[keyof typeof SecurityEventType];

export const SecurityEventTypeSchema = z.enum([
  'auth_success',
  'auth_failure',
  'rate_limit',
  'injection_attempt',
  'permission_denied',
  'anomaly',
  'sandbox_violation',
  'config_change',
  'secret_access',
  'artifact_quarantined',
  'artifact_blocked',
  'artifact_released',
  'threat_detected',
  'escalation_triggered',
  'offender_tracked',
]);

// Security event schema
export const SecurityEventSchema = z.object({
  id: z.guid(),
  type: SecurityEventTypeSchema,
  severity: SeveritySchema,
  message: z.string().max(1024),

  // Context (all optional, sanitized)
  userId: z.string().optional(),
  ipAddress: IpAddressSchema.optional(),
  userAgent: z.string().max(512).optional(),
  resource: z.string().max(256).optional(),
  action: z.string().max(128).optional(),

  // Additional details (must be serializable, no functions)
  details: z.record(z.string(), z.unknown()).optional(),

  // Timestamps
  timestamp: z.number().int().positive(),

  // Acknowledgment
  acknowledged: z.boolean().default(false),
  acknowledgedBy: z.string().optional(),
  acknowledgedAt: z.number().int().positive().optional(),
});

export type SecurityEvent = z.infer<typeof SecurityEventSchema>;

// Role definitions for RBAC
export const Role = {
  ADMIN: 'admin',
  OPERATOR: 'operator',
  AUDITOR: 'auditor',
  VIEWER: 'viewer',
  SERVICE: 'service',
} as const;

export type Role = (typeof Role)[keyof typeof Role];

export const RoleSchema = z.enum(['admin', 'operator', 'auditor', 'viewer', 'service']);

// Permission definition
export const PermissionSchema = z.object({
  resource: z.string(),
  actions: z.array(z.string()),
  conditions: z
    .array(
      z.object({
        field: z.string(),
        operator: z.enum(['eq', 'neq', 'in', 'nin', 'gt', 'gte', 'lt', 'lte']),
        value: z.unknown().optional(),
      })
    )
    .optional(),
});

export type Permission = z.infer<typeof PermissionSchema>;

// Role with permissions
export const RoleDefinitionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  permissions: z.array(PermissionSchema),
  inheritFrom: z.array(z.string()).optional(),
});

export type RoleDefinition = z.infer<typeof RoleDefinitionSchema>;

// Audit log entry with chain integrity
export const AuditEntrySchema = z.object({
  // Identification
  id: z.guid(),
  correlationId: z.guid().optional(),

  // Event data
  event: z.string(),
  level: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'security']),
  message: z.string(),

  // Context
  userId: z.string().optional(),
  taskId: z.guid().optional(),

  // Sanitized metadata (no secrets)
  metadata: z.record(z.string(), z.unknown()).optional(),

  // Timestamps
  timestamp: z.number().int().positive(),

  // Chain integrity (critical for audit trail)
  integrity: z.object({
    version: z.string(),
    signature: z.string().length(64), // HMAC-SHA256 hex
    previousEntryHash: z.string().length(64), // SHA-256 hex
  }),
});

export type AuditEntry = z.infer<typeof AuditEntrySchema>;

// Rate limit rule
export const RateLimitRuleSchema = z.object({
  name: z.string(),
  windowMs: z.number().int().positive(),
  maxRequests: z.number().int().positive(),
  keyType: z.enum(['ip', 'user', 'api_key', 'global']),
  onExceed: z.enum(['reject', 'delay', 'log_only']).default('reject'),
  skipIf: z.custom<(context: unknown) => boolean>((v) => typeof v === 'function').optional(),
});

export type RateLimitRule = z.infer<typeof RateLimitRuleSchema>;

// Authentication token payload
export const TokenPayloadSchema = z.object({
  sub: z.string(), // User ID
  role: RoleSchema,
  permissions: z.array(z.string()),
  iat: z.number().int().positive(), // Issued at
  exp: z.number().int().positive(), // Expiry
  jti: z.guid(), // Token ID for revocation
  // Optional enrichment fields (non-breaking — absent on admin tokens)
  email: z.string().optional(),
  displayName: z.string().optional(),
});

export type TokenPayload = z.infer<typeof TokenPayloadSchema>;

// ─── User ────────────────────────────────────────────────────────────

export const UserSchema = z.object({
  id: z.string(),
  email: z.string().email(),
  displayName: z.string().default(''),
  isAdmin: z.boolean().default(false),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
});

export type User = z.infer<typeof UserSchema>;

export const UserCreateSchema = z.object({
  id: z.string().optional(),
  email: z.string().email(),
  displayName: z.string().default(''),
  hashedPassword: z.string().nullable().optional(),
  isAdmin: z.boolean().default(false),
});

export type UserCreate = z.infer<typeof UserCreateSchema>;

export const UserUpdateSchema = partialWithoutDefaults(UserCreateSchema).omit({ id: true });
export type UserUpdate = z.infer<typeof UserUpdateSchema>;

// ── Input Validation Result Types ─────────────────────────────────────────────
// Shared so the MCP layer can reference them without a circular dep on core.

export interface ValidationWarning {
  code: string;
  message: string;
  severity: 'low' | 'medium' | 'high';
  position?: number;
  pattern?: string;
}

export interface ValidationResult {
  valid: boolean;
  sanitized: string;
  warnings: ValidationWarning[];
  blocked: boolean;
  blockReason?: string;
  /** Weighted injection risk score in [0, 1]. 0 = clean; ≥ threshold triggers jailbreakAction. */
  injectionScore: number;
}

export interface ValidationContext {
  userId?: string;
  source?: string;
  correlationId?: string;
}
