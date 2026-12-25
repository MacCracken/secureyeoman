/**
 * Task Executor for SecureYeoman
 *
 * Security considerations:
 * - All tasks run with timeout enforcement
 * - Resource usage is tracked and limited
 * - Pre-execution security checks
 * - Audit logging of all task operations
 */

import { uuidv7, sha256 } from '../utils/crypto.js';
import {
  getLogger,
  createNoopLogger,
  type SecureLogger,
  type LogContext,
} from '../logging/logger.js';
import { type AuditChain } from '../logging/audit-chain.js';
import { type InputValidator } from '../security/input-validator.js';
import { type RateLimiterLike } from '../security/rate-limiter.js';
import { getRBAC, type PermissionCheck } from '../security/rbac.js';
import {
  TaskStatus,
  TaskType,
  type Task,
  type TaskCreate,
  type ResourceUsage,
} from '@secureyeoman/shared';
import type { Sandbox, SandboxOptions } from '../sandbox/types.js';
import type { TaskStorage } from './task-storage.js';
import { toErrorMessage } from '../utils/errors.js';

export interface TaskExecutorConfig {
  /** Maximum concurrent tasks */
  maxConcurrent: number;
  /** Default task timeout in ms */
  defaultTimeoutMs: number;
  /** Maximum task timeout in ms */
  maxTimeoutMs: number;
}

export interface ExecutionContext {
  userId: string;
  role: string;
  correlationId?: string;
  ipAddress?: string;
  userAgent?: string;
  aiClient?: import('../ai/client.js').AIClient;
  personalityId?: string;
  personalityName?: string;
}

export interface TaskHandler {
  type: TaskType;
  execute: (task: Task, context: ExecutionContext, input: unknown) => Promise<unknown>;
  requiredPermissions: PermissionCheck[];
  /**
   * For the gateway's own code, which needs its database and its AI client: it runs in this
   * process. Without it the sandbox, if there is one, runs the handler.
   */
  inGateway?: boolean;
}

/** What `submit` answers. The output is for the caller only: the stored task has its hash. */
export type FinishedTask = Task & { output?: unknown };

/** Why a task was not taken. `status` is the HTTP status that says the same. */
export class TaskRefusedError extends Error {
  constructor(
    readonly status: 400 | 429 | 501,
    message: string
  ) {
    super(message);
    this.name = 'TaskRefusedError';
  }
}

interface TaskEntry {
  task: Task;
  context: ExecutionContext;
  startTime: number;
  abortController: AbortController;
}

/**
 * Manages task execution with security controls
 */
export class TaskExecutor {
  private readonly config: TaskExecutorConfig;
  private readonly handlers = new Map<TaskType, TaskHandler>();
  private readonly activeTasks = new Map<string, TaskEntry>();
  private readonly taskQueue: {
    task: Task;
    context: ExecutionContext;
    input: unknown;
    resolve: (task: FinishedTask) => void;
    reject: (error: Error) => void;
  }[] = [];
  private readonly validator: InputValidator;
  private readonly rateLimiter: RateLimiterLike;
  private readonly auditChain: AuditChain;
  private readonly sandbox: Sandbox | null;
  private readonly sandboxOptions: SandboxOptions | undefined;
  private readonly taskStorage: TaskStorage | null;
  private logger: SecureLogger | null = null;
  private processing = false;
  private onChange: ((task: Task) => void) | null = null;

  constructor(
    config: TaskExecutorConfig,
    validator: InputValidator,
    rateLimiter: RateLimiterLike,
    auditChain: AuditChain,
    sandbox?: Sandbox,
    sandboxOptions?: SandboxOptions,
    taskStorage?: TaskStorage
  ) {
    this.config = config;
    this.validator = validator;
    this.rateLimiter = rateLimiter;
    this.auditChain = auditChain;
    this.sandbox = sandbox ?? null;
    this.sandboxOptions = sandboxOptions;
    this.taskStorage = taskStorage ?? null;
  }

  private getLogger(): SecureLogger {
    if (!this.logger) {
      try {
        this.logger = getLogger().child({ component: 'TaskExecutor' });
      } catch {
        return createNoopLogger();
      }
    }
    return this.logger;
  }

  /**
   * Register a task handler
   */
  registerHandler(handler: TaskHandler): void {
    this.handlers.set(handler.type, handler);
    this.getLogger().info({ type: handler.type }, 'Task handler registered');
  }

  /** Called with every task that is created, starts or ends. */
  setChangeListener(listener: (task: Task) => void): void {
    this.onChange = listener;
  }

  /** The tasks that run now. */
  getActiveTasks(): Task[] {
    return [...this.activeTasks.values()].map(({ task }) => task);
  }

  /**
   * Create and submit a task for execution. Throws TaskRefusedError, or PermissionDeniedError,
   * when it is not taken; a task that was taken and fails is returned with its error.
   */
  async submit(create: TaskCreate, context: ExecutionContext): Promise<FinishedTask> {
    const logContext: LogContext = {
      userId: context.userId,
      correlationId: context.correlationId,
    };

    // Validate input
    const inputStr = JSON.stringify(create.input ?? null);
    const validation = this.validator.validate(inputStr, {
      userId: context.userId,
      correlationId: context.correlationId,
    });

    if (!validation.valid) {
      await this.auditChain.record({
        event: 'task_rejected',
        level: 'warn',
        message: `Task rejected: ${validation.blockReason ?? 'validation failed'}`,
        userId: context.userId,
        correlationId: context.correlationId,
        metadata: {
          taskType: create.type,
          taskName: create.name,
          reason: validation.blockReason,
        },
      });

      throw new TaskRefusedError(
        400,
        `Input validation failed: ${validation.blockReason ?? 'unknown reason'}`
      );
    }

    // Check rate limit
    const rateLimitResult = await this.rateLimiter.check('task_creation', context.userId, {
      userId: context.userId,
      ipAddress: context.ipAddress,
    });

    if (!rateLimitResult.allowed) {
      await this.auditChain.record({
        event: 'task_rate_limited',
        level: 'warn',
        message: 'Task creation rate limited',
        userId: context.userId,
        correlationId: context.correlationId,
        metadata: {
          retryAfter: rateLimitResult.retryAfter,
        },
      });

      throw new TaskRefusedError(
        429,
        `Rate limited. Retry after ${String(rateLimitResult.retryAfter ?? 60)} seconds`
      );
    }

    // Check permissions
    const handler = this.handlers.get(create.type);
    if (!handler) {
      const known = [...this.handlers.keys()].join(', ') || 'none';
      throw new TaskRefusedError(
        501,
        `No handler registered for task type: ${create.type}. This server runs tasks of type: ${known}`
      );
    }

    const rbac = getRBAC();
    for (const permission of handler.requiredPermissions) {
      rbac.requirePermission(context.role, permission, context.userId);
    }

    // Create task
    const now = Date.now();
    const task: Task = {
      id: uuidv7(),
      correlationId: context.correlationId ?? uuidv7(),
      parentTaskId: create.parentTaskId,
      type: create.type,
      name: create.name,
      description: create.description,
      inputHash: sha256(inputStr),
      status: TaskStatus.PENDING,
      createdAt: now,
      timeoutMs: Math.min(
        create.timeoutMs ?? this.config.defaultTimeoutMs,
        this.config.maxTimeoutMs
      ),
      securityContext: {
        userId: context.userId,
        role: context.role,
        permissionsUsed: handler.requiredPermissions.map((p) => `${p.resource}:${p.action}`),
        ipAddress: context.ipAddress,
        userAgent: context.userAgent,
        personalityId: context.personalityId,
        personalityName: context.personalityName,
      },
    };

    // Log task creation
    this.getLogger().info(
      {
        ...logContext,
        taskId: task.id,
        taskType: task.type,
        taskName: task.name,
      },
      'Task created'
    );

    await this.auditChain.record({
      event: 'task_created',
      level: 'info',
      message: `Task created: ${task.name}`,
      userId: context.userId,
      taskId: task.id,
      correlationId: task.correlationId,
      metadata: {
        taskType: task.type,
        timeoutMs: task.timeoutMs,
      },
    });

    // Persist task — must await before queuing so that any updateTask calls
    // in executeTask cannot race against an uncommitted INSERT.
    await this.taskStorage?.storeTask(task);

    // Queue for execution
    return new Promise((resolve, reject) => {
      this.taskQueue.push({ task, context, input: create.input, resolve, reject });
      this.onChange?.(task);
      void this.processQueue();
    });
  }

  /**
   * Process the task queue
   */
  private async processQueue(): Promise<void> {
    if (this.processing) {
      return;
    }

    this.processing = true;

    try {
      // Loop until queue is drained or at capacity — re-check after each
      // iteration so items enqueued while we were processing are not missed.
      while (this.taskQueue.length > 0 && this.activeTasks.size < this.config.maxConcurrent) {
        const item = this.taskQueue.shift();
        if (!item) break;

        const { task, context, input, resolve, reject } = item;

        // Execute task
        this.executeTask(task, context, input).then(resolve).catch(reject);
      }
    } finally {
      this.processing = false;

      // Re-check: items may have been enqueued while we were processing
      if (this.taskQueue.length > 0 && this.activeTasks.size < this.config.maxConcurrent) {
        void this.processQueue();
      }
    }
  }

  /**
   * Execute a single task
   */
  private async executeTask(
    task: Task,
    context: ExecutionContext,
    input: unknown
  ): Promise<FinishedTask> {
    const abortController = new AbortController();
    const startTime = Date.now();

    // Track active task
    this.activeTasks.set(task.id, {
      task,
      context,
      startTime,
      abortController,
    });

    // Update status to running
    task.status = TaskStatus.RUNNING;
    task.startedAt = startTime;
    void this.taskStorage?.updateTask(task.id, { status: task.status, startedAt: startTime });

    const logContext: LogContext = {
      userId: context.userId,
      taskId: task.id,
      correlationId: task.correlationId,
    };

    this.getLogger().info(logContext, 'Task started');
    this.onChange?.(task);

    // Set up timeout
    const timeoutId = setTimeout(() => {
      abortController.abort();
    }, task.timeoutMs);

    try {
      // Get handler
      const handler = this.handlers.get(task.type);
      if (!handler) {
        throw new Error(`No handler for task type: ${task.type}`);
      }

      // Execute with abort signal, optionally sandboxed
      const executeFn = () => handler.execute(task, context, input);
      const executionPromise =
        this.sandbox && !handler.inGateway
          ? this.sandbox.run(executeFn, this.sandboxOptions).then(async (sandboxResult) => {
              // Log sandbox violations
              if (sandboxResult.violations.length > 0) {
                this.getLogger().warn(
                  {
                    ...logContext,
                    violations: sandboxResult.violations.map((v) => v.description),
                  },
                  'Sandbox violations during task execution'
                );
                await this.auditChain.record({
                  event: 'sandbox_violation',
                  level: 'warn',
                  message: `Sandbox violations in task: ${task.name}`,
                  userId: context.userId,
                  taskId: task.id,
                  correlationId: task.correlationId,
                  metadata: {
                    violations: sandboxResult.violations,
                    resourceUsage: sandboxResult.resourceUsage,
                  },
                });
              }
              if (!sandboxResult.success) {
                throw sandboxResult.error ?? new Error('Sandbox execution failed');
              }
              return sandboxResult.result;
            })
          : executeFn();

      const result = await Promise.race([
        executionPromise,
        new Promise((_, reject) => {
          abortController.signal.addEventListener(
            'abort',
            () => {
              reject(new Error('Task timeout'));
            },
            { once: true }
          );
        }),
      ]);

      // Success
      const endTime = Date.now();
      task.status = TaskStatus.COMPLETED;
      task.completedAt = endTime;
      task.durationMs = endTime - startTime;
      task.result = {
        success: true,
        outputHash: sha256(JSON.stringify(result) ?? 'null'),
      };

      // Estimate resource usage (simplified)
      task.resources = this.estimateResources(startTime, endTime);

      // Persist completion
      void this.taskStorage?.updateTask(task.id, {
        status: task.status,
        completedAt: task.completedAt,
        durationMs: task.durationMs,
        result: task.result,
        resources: task.resources,
      });

      this.getLogger().info(
        {
          ...logContext,
          durationMs: task.durationMs,
        },
        'Task completed'
      );

      await this.auditChain.record({
        event: 'task_completed',
        level: 'info',
        message: `Task completed: ${task.name}`,
        userId: context.userId,
        taskId: task.id,
        correlationId: task.correlationId,
        metadata: {
          durationMs: task.durationMs,
          resources: task.resources,
        },
      });

      return { ...task, output: result };
    } catch (error) {
      const endTime = Date.now();
      const isTimeout = error instanceof Error && error.message === 'Task timeout';

      task.status = isTimeout ? TaskStatus.TIMEOUT : TaskStatus.FAILED;
      task.completedAt = endTime;
      task.durationMs = endTime - startTime;
      task.result = {
        success: false,
        error: {
          code: isTimeout ? 'TIMEOUT' : 'EXECUTION_ERROR',
          message: toErrorMessage(error),
          recoverable: false,
        },
      };

      task.resources = this.estimateResources(startTime, endTime);

      // Persist failure
      void this.taskStorage?.updateTask(task.id, {
        status: task.status,
        completedAt: task.completedAt,
        durationMs: task.durationMs,
        result: task.result,
        resources: task.resources,
      });

      this.getLogger().error(
        {
          ...logContext,
          error: toErrorMessage(error),
          status: task.status,
          durationMs: task.durationMs,
        },
        'Task failed'
      );

      await this.auditChain.record({
        event: 'task_failed',
        level: 'error',
        message: `Task failed: ${task.name}`,
        userId: context.userId,
        taskId: task.id,
        correlationId: task.correlationId,
        metadata: {
          error: task.result.error,
          durationMs: task.durationMs,
        },
      });

      return task;
    } finally {
      clearTimeout(timeoutId);
      this.activeTasks.delete(task.id);
      this.onChange?.(task);

      // Process next task in queue
      void this.processQueue();
    }
  }

  /**
   * Cancel a running task
   */
  async cancel(taskId: string, context: ExecutionContext): Promise<boolean> {
    const entry = this.activeTasks.get(taskId);

    if (!entry) {
      return false;
    }

    // Check permission to cancel
    const rbac = getRBAC();
    rbac.requirePermission(
      context.role,
      {
        resource: 'tasks',
        action: 'cancel',
      },
      context.userId
    );

    // Abort the task
    entry.abortController.abort();
    entry.task.status = TaskStatus.CANCELLED;

    await this.auditChain.record({
      event: 'task_cancelled',
      level: 'info',
      message: `Task cancelled: ${entry.task.name}`,
      userId: context.userId,
      taskId: taskId,
      correlationId: entry.task.correlationId,
    });

    return true;
  }

  /**
   * Get active task count
   */
  getActiveCount(): number {
    return this.activeTasks.size;
  }

  /**
   * Get queue depth
   */
  getQueueDepth(): number {
    return this.taskQueue.length;
  }

  /**
   * Estimate resource usage (simplified)
   */
  private estimateResources(startTime: number, endTime: number): ResourceUsage {
    const durationMs = endTime - startTime;

    return {
      tokens: {
        input: 0,
        output: 0,
        total: 0,
        cached: 0,
      },
      memoryPeakMb: process.memoryUsage().heapUsed / 1024 / 1024,
      cpuTimeMs: durationMs, // Simplified
      networkBytes: {
        sent: 0,
        received: 0,
      },
      apiCalls: [],
    };
  }
}

/**
 * Create a task executor with default configuration
 */
export function createTaskExecutor(
  validator: InputValidator,
  rateLimiter: RateLimiterLike,
  auditChain: AuditChain,
  config?: Partial<TaskExecutorConfig>,
  sandbox?: Sandbox,
  sandboxOptions?: SandboxOptions,
  taskStorage?: TaskStorage
): TaskExecutor {
  const defaultConfig: TaskExecutorConfig = {
    maxConcurrent: 10,
    defaultTimeoutMs: 300000, // 5 minutes
    maxTimeoutMs: 3600000, // 1 hour
    ...config,
  };

  return new TaskExecutor(
    defaultConfig,
    validator,
    rateLimiter,
    auditChain,
    sandbox,
    sandboxOptions,
    taskStorage
  );
}
