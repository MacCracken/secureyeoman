/**
 * WorkflowManager — Coordination layer for workflow definitions and runs.
 *
 * Thin orchestration layer that mirrors SwarmManager's pattern.
 * Async execution via setImmediate — triggerRun returns 202 immediately.
 */

import type { SecureLogger } from '../logging/logger.js';
import { errorToString } from '../utils/errors.js';
import { WorkflowStorage } from './workflow-storage.js';
import { WorkflowEngine, type WorkflowEngineDeps } from './workflow-engine.js';
import {
  WorkflowSchedules,
  type ScheduledWorkflow,
  type ScheduleOwner,
} from './workflow-schedules.js';
import { BUILTIN_WORKFLOW_TEMPLATES } from './workflow-templates.js';
import type {
  WorkflowDefinition,
  WorkflowDefinitionCreate,
  WorkflowDefinitionUpdate,
  WorkflowRun,
  WorkflowStepRun,
} from '@secureyeoman/shared';
import type { WorkflowVersionManager } from './workflow-version-manager.js';

/** The engine reads what it is given anew for each step, so that a getter can stand for it. */
export interface WorkflowManagerDeps extends WorkflowEngineDeps {
  // Versioning (Phase 114)
  workflowVersionManager?: WorkflowVersionManager | null;
  securityConfig?: { allowNetBoxWrite?: boolean; allowWorkflows?: boolean };
  /**
   * Do something with the rights of whoever set up a schedule, or throw what is in the way.
   * Without it, no workflow runs on a schedule.
   */
  runAs?: (owner: ScheduleOwner, work: () => Promise<unknown>) => Promise<void>;
}

export class WorkflowManager {
  private readonly storage: WorkflowStorage;
  private readonly engine: WorkflowEngine;
  private readonly logger: SecureLogger;
  private readonly workflowVersionManager: WorkflowVersionManager | null;
  private readonly schedules: WorkflowSchedules | null = null;

  constructor(deps: WorkflowManagerDeps) {
    this.storage = deps.storage;
    this.logger = deps.logger;
    this.workflowVersionManager = deps.workflowVersionManager ?? null;
    this.engine = new WorkflowEngine(deps, deps.logger.child({ component: 'WorkflowEngine' }));
    const { runAs } = deps;
    if (runAs) {
      this.schedules = new WorkflowSchedules({
        storage: deps.storage,
        start: (workflow, input) => this.startScheduled(workflow, input, runAs),
        isAllowed: () => deps.securityConfig?.allowWorkflows ?? false,
        logger: deps.logger.child({ component: 'WorkflowSchedules' }),
      });
    }
  }

  // ── Lifecycle ─────────────────────────────────────────────────

  async initialize(): Promise<void> {
    await this.storage.seedBuiltinWorkflows(BUILTIN_WORKFLOW_TEMPLATES);
    this.logger.debug('Workflow built-in templates seeded');
    this.schedules?.start();
  }

  /** Start no more workflows on a schedule. */
  stop(): void {
    this.schedules?.stop();
  }

  // ── Definition operations ─────────────────────────────────────

  /** @param setUpBy Whose rights apply when it runs on a schedule. Without, it does not. */
  async createDefinition(
    data: WorkflowDefinitionCreate,
    setUpBy?: ScheduleOwner
  ): Promise<WorkflowDefinition> {
    return this.storage.createDefinition(data, setUpBy);
  }

  async getDefinition(id: string): Promise<WorkflowDefinition | null> {
    return this.storage.getDefinition(id);
  }

  async listDefinitions(opts?: {
    limit?: number;
    offset?: number;
  }): Promise<{ definitions: WorkflowDefinition[]; total: number }> {
    return this.storage.listDefinitions(opts);
  }

  async updateDefinition(
    id: string,
    data: WorkflowDefinitionUpdate,
    setUpBy?: ScheduleOwner
  ): Promise<WorkflowDefinition | null> {
    const result = await this.storage.updateDefinition(id, data, setUpBy);
    if (result) {
      // Fire-and-forget version recording
      this.workflowVersionManager?.recordVersion(id).catch((err: unknown) => {
        this.logger.error({ err }, 'Failed to record workflow version');
      });
    }
    return result;
  }

  async deleteDefinition(id: string): Promise<boolean> {
    return this.storage.deleteDefinition(id);
  }

  // ── Run operations ────────────────────────────────────────────

  /**
   * Trigger a workflow run asynchronously.
   * Creates the run record and returns immediately (202).
   * Actual execution happens in the background via setImmediate.
   */
  async triggerRun(
    id: string,
    input?: Record<string, unknown>,
    triggeredBy = 'manual'
  ): Promise<WorkflowRun> {
    const definition = await this.storage.getDefinition(id);
    if (!definition) {
      throw new Error(`Workflow not found: ${id}`);
    }
    if (!definition.isEnabled) {
      throw new Error(`Workflow is disabled: ${definition.name}`);
    }

    const run = await this.storage.createRun(definition.id, definition.name, input, triggeredBy);

    setImmediate(() => {
      this.engine.execute(run, definition).catch((err: unknown) => {
        this.logger.error(
          {
            runId: run.id,
            error: errorToString(err),
          },
          'Workflow engine execution error'
        );
      });
    });

    return run;
  }

  private async startScheduled(
    { id, name, owner }: ScheduledWorkflow,
    input: Record<string, unknown>,
    runAs: NonNullable<WorkflowManagerDeps['runAs']>
  ): Promise<void> {
    try {
      await runAs(owner, () => this.triggerRun(id, input, 'schedule'));
    } catch (err) {
      // Where somebody who misses the run looks for it
      const run = await this.storage.createRun(id, name, input, 'schedule');
      const error = `Not started: ${errorToString(err)}`;
      await this.storage.updateRun(run.id, { status: 'failed', error, completedAt: Date.now() });
      this.logger.warn({ workflowId: id, error }, 'Scheduled workflow not started');
    }
  }

  async getRun(runId: string): Promise<(WorkflowRun & { stepRuns: WorkflowStepRun[] }) | null> {
    const run = await this.storage.getRun(runId);
    if (!run) return null;
    const stepRuns = await this.storage.getStepRunsForRun(runId);
    return { ...run, stepRuns };
  }

  async listRuns(
    workflowId?: string,
    opts?: { limit?: number; offset?: number }
  ): Promise<{ runs: WorkflowRun[]; total: number }> {
    return this.storage.listRuns(workflowId, opts);
  }

  async cancelRun(runId: string): Promise<WorkflowRun | null> {
    const run = await this.storage.getRun(runId);
    if (!run) return null;
    if (run.status !== 'pending' && run.status !== 'running') return run;
    const cancelled = await this.storage.updateRun(runId, {
      status: 'cancelled',
      completedAt: Date.now(),
    });
    this.engine.cancel(runId);
    // Null when it has just ended by itself
    return cancelled ?? this.storage.getRun(runId);
  }
}
