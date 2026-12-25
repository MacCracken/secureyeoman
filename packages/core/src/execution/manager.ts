/**
 * CodeExecutionManager — Manages code execution sessions,
 * runtime dispatch, secrets filtering, and approval workflow.
 */

import { createHash } from 'node:crypto';
import type { ExecutionConfig } from '@secureyeoman/shared';
import type { AuditChain } from '../logging/audit-chain.js';
import type { SecureLogger } from '../logging/logger.js';
import { ExecutionStorage } from './storage.js';
import type {
  ExecutionRequest,
  ExecutionResult,
  ExecutionSession,
  ApprovalRecord,
  RuntimeType,
} from './types.js';
import { NodeRuntime, PythonRuntime, ShellRuntime, type RuntimeAdapter } from './runtimes.js';
import { createSecretsFilter } from './secrets-filter.js';

export interface CodeExecutionManagerDeps {
  storage: ExecutionStorage;
  logger: SecureLogger;
  auditChain: AuditChain;
  /** Whether the security policy allows code execution; asked on every run. */
  isAllowed: () => boolean;
}

export class ExecutionNotAllowedError extends Error {
  constructor() {
    super('Code execution is switched off in the security policy (allowExecution)');
    this.name = 'ExecutionNotAllowedError';
  }
}

const DEFAULT_TIMEOUT = 30_000;
const MAX_OUTPUT_LENGTH = 1_000_000; // 1 MB
const SESSION_EXPIRY_CHECK_INTERVAL_MS = 60_000;
/** How long after it was asked for an approval can be given and used. */
const APPROVAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export class CodeExecutionManager {
  private readonly config: ExecutionConfig;
  private readonly deps: CodeExecutionManagerDeps;
  private readonly runtimes = new Map<RuntimeType, RuntimeAdapter>();
  private readonly secretsFilter: (line: string) => string;
  private expiryTimer: NodeJS.Timeout | null = null;

  constructor(config: ExecutionConfig, deps: CodeExecutionManagerDeps) {
    this.config = config;
    this.deps = deps;

    // Register runtime adapters
    this.runtimes.set('node', new NodeRuntime());
    this.runtimes.set('python', new PythonRuntime());
    this.runtimes.set('shell', new ShellRuntime());

    // Build secrets filter from config patterns
    this.secretsFilter = createSecretsFilter(config.secretPatterns);
  }

  async initialize(): Promise<void> {
    // Expire any sessions that outlived their timeout from a previous run
    const expired = await this.deps.storage.expireStaleSessions(this.config.sessionTimeout);
    if (expired > 0) {
      this.deps.logger.debug(
        {
          component: 'execution',
          count: expired,
        },
        'Expired stale sessions on startup'
      );
    }

    // Start periodic expiry check
    this.expiryTimer = setInterval(() => {
      void this.expireStaleSessions();
    }, SESSION_EXPIRY_CHECK_INTERVAL_MS);
    this.expiryTimer.unref();

    this.deps.logger.debug(
      {
        component: 'execution',
      },
      'CodeExecutionManager initialized'
    );
  }

  // ── Execution ───────────────────────────────────────────────────

  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    if (!this.config.enabled) {
      throw new Error('Code execution is disabled');
    }
    if (!this.deps.isAllowed()) throw new ExecutionNotAllowedError();

    // Validate runtime is allowed
    if (!this.config.allowedRuntimes.includes(request.runtime)) {
      throw new Error(
        `Runtime '${request.runtime}' is not allowed. Allowed: ${this.config.allowedRuntimes.join(', ')}`
      );
    }

    const adapter = this.runtimes.get(request.runtime);
    if (!adapter) {
      throw new Error(`No runtime adapter for '${request.runtime}'`);
    }

    // Validate code safety
    const validation = adapter.validateCode(request.code);
    if (!validation.valid) {
      throw new Error(`Code validation failed: ${validation.errors.join('; ')}`);
    }

    // Get the session, or make sure that a new one may be made
    let session: ExecutionSession | null = null;
    if (request.sessionId) {
      const existing = await this.deps.storage.getSession(request.sessionId);
      if (!existing) {
        throw new Error(`Session '${request.sessionId}' not found`);
      }
      if (existing.status !== 'active') {
        throw new Error(`Session '${request.sessionId}' is ${existing.status}`);
      }
      if (existing.runtime !== request.runtime) {
        throw new Error(
          `Session runtime mismatch: expected '${existing.runtime}', got '${request.runtime}'`
        );
      }
      session = existing;
    } else {
      // Check concurrent session limit
      const { sessions: allSessions } = await this.deps.storage.listSessions();
      const activeSessions = allSessions.filter((s) => s.status === 'active');
      if (activeSessions.length >= this.config.maxConcurrent) {
        throw new Error(`Maximum concurrent sessions (${this.config.maxConcurrent}) reached`);
      }
    }

    // Last, so that no approval is used up by a request that cannot run
    await this.requireApproval(request);

    session ??= await this.deps.storage.createSession({
      runtime: request.runtime,
      userId: request.userId,
    });

    // Execute code via the runtime adapter
    const timeout = request.timeout ?? DEFAULT_TIMEOUT;
    const startTime = Date.now();
    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    let truncated = false;

    try {
      for await (const chunk of adapter.execute(request.code, session, {
        timeout,
        signal: request.signal,
      })) {
        exitCode = chunk.exitCode ?? exitCode;
        const filtered = this.secretsFilter(chunk.data);
        if (chunk.stream === 'stdout') {
          stdout += filtered;
        } else {
          stderr += filtered;
        }

        // Truncate if output exceeds max
        if (stdout.length + stderr.length > MAX_OUTPUT_LENGTH) {
          truncated = true;
          stdout = stdout.slice(0, MAX_OUTPUT_LENGTH / 2);
          stderr = stderr.slice(0, MAX_OUTPUT_LENGTH / 2);
          break;
        }
      }
    } catch (err) {
      exitCode = 1;
      stderr += err instanceof Error ? err.message : 'Execution failed';
    }

    const duration = Date.now() - startTime;

    // Update session last activity
    await this.deps.storage.updateSession(session.id, {
      lastActivity: Date.now(),
      ...(request.oneOff && { status: 'expired' as const }),
    });

    // Record execution in history
    const result = await this.deps.storage.recordExecution({
      sessionId: session.id,
      code: this.secretsFilter(request.code),
      exitCode,
      stdout,
      stderr,
      duration,
      truncated,
    });

    // Audit trail
    await this.auditRecord('code_executed', {
      executionId: result.id,
      sessionId: session.id,
      runtime: request.runtime,
      exitCode,
      duration,
      truncated,
      codeLength: request.code.length,
    });

    return result;
  }

  /**
   * Throws ApprovalRequiredError unless the approval policy lets this run pass:
   * `always` needs an approval of this very code for each run, `first-time` one
   * of the runtime until the user has run something with it.
   */
  private async requireApproval(request: ExecutionRequest): Promise<void> {
    const { approvalPolicy } = this.config;
    if (approvalPolicy === 'none') return;

    const requestedBy = request.userId ?? '';
    const firstTime = approvalPolicy === 'first-time';
    if (firstTime && (await this.deps.storage.hasUsedRuntime(request.runtime, requestedBy))) return;

    const approval = {
      requestId: firstTime
        ? `runtime:${request.runtime}`
        : `code:${request.runtime}:${createHash('sha256').update(request.code).digest('hex')}`,
      requestedBy,
      maxAgeMs: APPROVAL_MAX_AGE_MS,
    };
    if (await this.deps.storage.useApproval(approval)) return;

    const { id } = await this.deps.storage.createApproval(approval);
    throw new ApprovalRequiredError(
      firstTime
        ? `First-time execution of '${request.runtime}' runtime requires approval`
        : 'Execution requires approval',
      id
    );
  }

  // ── Session management ──────────────────────────────────────────

  async createSession(runtime: RuntimeType): Promise<ExecutionSession> {
    if (!this.config.allowedRuntimes.includes(runtime)) {
      throw new Error(
        `Runtime '${runtime}' is not allowed. Allowed: ${this.config.allowedRuntimes.join(', ')}`
      );
    }

    const { sessions: allSessions } = await this.deps.storage.listSessions();
    const activeSessions = allSessions.filter((s) => s.status === 'active');
    if (activeSessions.length >= this.config.maxConcurrent) {
      throw new Error(`Maximum concurrent sessions (${this.config.maxConcurrent}) reached`);
    }

    const session = await this.deps.storage.createSession({ runtime });

    await this.auditRecord('session_created', {
      sessionId: session.id,
      runtime,
    });

    return session;
  }

  async getSession(id: string): Promise<ExecutionSession | null> {
    return this.deps.storage.getSession(id);
  }

  async listSessions(opts?: {
    limit?: number;
    offset?: number;
  }): Promise<{ sessions: ExecutionSession[]; total: number }> {
    return this.deps.storage.listSessions(opts);
  }

  async terminateSession(id: string): Promise<boolean> {
    const session = await this.deps.storage.getSession(id);
    if (!session) return false;
    if (session.status !== 'active') return false;

    const adapter = this.runtimes.get(session.runtime);
    if (adapter) {
      await adapter.cleanup(session);
    }

    const updated = await this.deps.storage.updateSession(id, {
      status: 'terminated',
    });

    if (updated) {
      await this.auditRecord('session_terminated', { sessionId: id });
    }

    return updated !== null;
  }

  // ── Approval workflow ───────────────────────────────────────────

  async approve(requestId: string): Promise<ApprovalRecord | null> {
    const approval = await this.deps.storage.updateApproval(
      requestId,
      'approved',
      APPROVAL_MAX_AGE_MS
    );

    if (approval) {
      await this.auditRecord('execution_approved', {
        approvalId: approval.id,
        requestId: approval.requestId,
      });
    }

    return approval;
  }

  async reject(requestId: string): Promise<ApprovalRecord | null> {
    const approval = await this.deps.storage.updateApproval(
      requestId,
      'rejected',
      APPROVAL_MAX_AGE_MS
    );

    if (approval) {
      await this.auditRecord('execution_rejected', {
        approvalId: approval.id,
        requestId: approval.requestId,
      });
    }

    return approval;
  }

  async listPendingApprovals(): Promise<ApprovalRecord[]> {
    return this.deps.storage.listPendingApprovals();
  }

  // ── Execution history ───────────────────────────────────────────

  async getExecutionHistory(filter?: {
    sessionId?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ executions: ExecutionResult[]; total: number }> {
    return this.deps.storage.listExecutions(filter);
  }

  // ── Config ──────────────────────────────────────────────────────

  getConfig(): ExecutionConfig {
    return this.config;
  }

  // ── Lifecycle ───────────────────────────────────────────────────

  async cleanup(): Promise<void> {
    if (this.expiryTimer) {
      clearInterval(this.expiryTimer);
      this.expiryTimer = null;
    }
    this.deps.logger.debug(
      {
        component: 'execution',
      },
      'CodeExecutionManager cleaned up'
    );
  }

  // ── Private helpers ─────────────────────────────────────────────

  private async expireStaleSessions(): Promise<void> {
    try {
      const expired = await this.deps.storage.expireStaleSessions(this.config.sessionTimeout);
      if (expired > 0) {
        this.deps.logger.debug(
          {
            component: 'execution',
            count: expired,
          },
          'Expired stale sessions'
        );
      }
    } catch {
      this.deps.logger.warn(
        {
          component: 'execution',
        },
        'Failed to expire stale sessions'
      );
    }
  }

  private async auditRecord(event: string, metadata: Record<string, unknown>): Promise<void> {
    try {
      await this.deps.auditChain.record({
        event,
        level: 'info',
        message: `Code execution: ${event}`,
        metadata,
      });
    } catch {
      this.deps.logger.warn(
        {
          component: 'execution',
        },
        'Failed to record execution audit event'
      );
    }
  }
}

export class ApprovalRequiredError extends Error {
  public readonly approvalId: string;

  constructor(message: string, approvalId: string) {
    super(message);
    this.name = 'ApprovalRequiredError';
    this.approvalId = approvalId;
  }
}
