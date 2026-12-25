/**
 * WorkflowEngine — DAG-based workflow executor.
 *
 * Executes workflow definitions step-by-step using topological sort.
 * Supports 16 step types, Mustache-style template resolution, retry policies,
 * and four error-handling modes (fail, continue, skip, fallback).
 *
 * Phase 73 adds 5 ML pipeline step types:
 *   data_curation, training_job, evaluation, conditional_deploy, human_approval
 *
 * Phase 90 adds 2 CI/CD step types:
 *   ci_trigger — dispatch a CI job, returns { runId, url, status: 'queued' }
 *   ci_wait   — poll until completion, returns { status, conclusion, logs_url, durationMs }
 */

import type { SecureLogger } from '../logging/logger.js';
import type { SubAgentManager } from '../agents/manager.js';
import type { SwarmManager } from '../agents/swarm-manager.js';
import type { AuditChain } from '../logging/audit-chain.js';
import { WorkflowStorage } from './workflow-storage.js';
import {
  evaluateCondition as safeEvalCondition,
  validateConditionExpression as safeValidateCondition,
} from './safe-eval.js';
import * as szal from '../native/szal.js';
import { OutputSchemaValidator } from '../security/output-schema-validator.js';
import type { DataCurationManager } from '../training/data-curation.js';
import type { EvaluationManager } from '../training/evaluation-manager.js';
import type { PipelineApprovalManager } from '../training/approval-manager.js';
import type { PipelineLineageStorage } from '../training/pipeline-lineage.js';
import type { DistillationManager } from '../training/distillation-manager.js';
import type { FinetuneManager } from '../training/finetune-manager.js';
import type { WorkflowDefinition, WorkflowRun, WorkflowStep } from '@secureyeoman/shared';
import { ApprovalRequiredError, type CodeExecutionManager } from '../execution/manager.js';
import type { ExecutionResult, RuntimeType } from '../execution/types.js';
import type { McpClientManager } from '../mcp/client.js';
import type { BrainManager } from '../brain/manager.js';
import { actingPersonality, allowedMcpTools, toModelName } from '../ai/mcp-tool-selection.js';
import { readMcpResult } from '../ai/chat-tools.js';
import { assertPublicUrl } from '../utils/ssrf-guard.js';
import type { AlertManager } from '../telemetry/alert-manager.js';
import type { CouncilManager } from '../agents/council-manager.js';
import { emitJobCompletion } from '../telemetry/job-completion-events.js';
import { withSpan } from '../telemetry/instrument.js';
import { CURATED_DATASETS_DIR, pathInside } from '../training/output-path.js';
import { errorToString } from '../utils/errors.js';
import { RunningRuns } from '../utils/running-runs.js';
import { sleep, untilAborted } from '../utils/sleep.js';

// ── Magic-number constants ───────────────────────────────────────────────────
const DEFAULT_RETRY_BACKOFF_MS = 1000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const WEBHOOK_TIMEOUT_MS = 30_000;
const MAX_WEBHOOK_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MB
const CI_FETCH_TIMEOUT_MS = 30_000;
const CI_ERROR_BODY_LIMIT = 1000;
const DEFAULT_CI_POLL_INTERVAL_MS = 10_000;
const CI_RUN_APPEARS_WITHIN_MS = 60_000;
const CI_RUN_POLL_INTERVAL_MS = 2_000;

const _outputSchemaValidator = new OutputSchemaValidator();

export class WorkflowCycleError extends Error {
  constructor(cycleStepIds: string[]) {
    super(`Workflow contains a cycle involving steps: ${cycleStepIds.join(', ')}`);
    this.name = 'WorkflowCycleError';
  }
}

export interface WorkflowEngineContext {
  steps: Record<string, { output: unknown; status: string }>;
  input: Record<string, unknown>;
  /** Fires when the run is cancelled. */
  signal?: AbortSignal;
  /** How many sub-workflows deep this run is. */
  depth?: number;
  /** The steps that a condition did not choose, and those that only follow them. */
  notTaken?: Set<string>;
}

/** Agnostic platform config for crew delegation step types. */
export interface AgnosticEngineConfig {
  /** Agnostic platform base URL. */
  url: string;
  /** API key for auth (preferred over email/password). */
  apiKey?: string;
  /** Email for JWT auth (fallback). */
  email?: string;
  /** Password for JWT auth (fallback). */
  password?: string;
  /** Default poll interval for crew_wait steps. */
  pollIntervalMs?: number;
  /** Default timeout for crew_wait steps. */
  timeoutMs?: number;
}

/** Credential bundle for CI/CD step types (ci_trigger, ci_wait). Phase 90. */
export interface CicdEngineConfig {
  /** GitHub token for GitHub Actions steps. */
  githubToken?: string;
  /** Address of the GitHub API (default: https://api.github.com). */
  githubApiUrl?: string;
  /** Jenkins server base URL. */
  jenkinsUrl?: string;
  /** Jenkins Basic Auth username. */
  jenkinsUsername?: string;
  /** Jenkins Basic Auth API token. */
  jenkinsApiToken?: string;
  /** GitLab server URL (default: https://gitlab.com). */
  gitlabUrl?: string;
  /** GitLab Personal Access Token. */
  gitlabToken?: string;
  /** Northflank API key. */
  northflankApiKey?: string;
}

export interface WorkflowEngineDeps {
  storage: WorkflowStorage;
  subAgentManager?: SubAgentManager | null;
  swarmManager?: SwarmManager | null;
  auditChain?: AuditChain | null;
  logger: SecureLogger;
  // ML Pipeline deps (Phase 73)
  dataCurationManager?: DataCurationManager | null;
  distillationManager?: DistillationManager | null;
  finetuneManager?: FinetuneManager | null;
  evaluationManager?: EvaluationManager | null;
  approvalManager?: PipelineApprovalManager | null;
  lineageStorage?: PipelineLineageStorage | null;
  // CI/CD deps (Phase 90)
  cicdConfig?: CicdEngineConfig | null;
  // Alert pipeline (Phase 104)
  alertManager?: AlertManager | null;
  // Council of AIs
  councilManager?: CouncilManager | null;
  // Agnostic crew delegation
  agnosticConfig?: AgnosticEngineConfig | null;
  /** The switches, limits and approval of code execution apply to the code in steps. */
  executionManager?: CodeExecutionManager | null;
  mcpClient?: McpClientManager | null;
  brainManager?: BrainManager | null;
  securityConfig?: { allowNetBoxWrite?: boolean };
}

/** What a path like `steps.gather.output.items` stands for. */
function readPath(path: string, { steps, input }: WorkflowEngineContext): unknown {
  let value: unknown = { steps, input };
  for (const part of path.trim().split('.')) {
    if (value === null || value === undefined) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A value with each text in it, however deep, replaced by what `map` makes of it. */
function mapTexts(value: unknown, map: (text: string) => unknown): unknown {
  if (typeof value === 'string') return map(value);
  if (Array.isArray(value)) return value.map((item) => mapTexts(item, map));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapTexts(item, map)]));
}

/** For a request that ends after a time, or with the run. */
function within(ms: number, { signal }: WorkflowEngineContext): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

const CODE_RUNTIMES: Record<string, RuntimeType> = {
  node: 'node',
  python: 'python',
  python3: 'python',
  shell: 'shell',
  bash: 'shell',
};

export class WorkflowEngine {
  private readonly storage: WorkflowStorage;
  private readonly subAgentManager: SubAgentManager | null;
  private readonly swarmManager: SwarmManager | null;
  private readonly auditChain: AuditChain | null;
  private readonly runs: RunningRuns;
  // Condition evaluation uses safe-eval (no more compiled function cache)
  // CI/CD config (Phase 90)
  private readonly cicdConfig: CicdEngineConfig | null;
  /** GitHub runs that a ci_trigger step has returned: each belongs to one step only. */
  private readonly triggeredCiRuns = new Set<number>();
  // Council of AIs
  private readonly councilManager: CouncilManager | null;
  // Agnostic crew delegation
  private readonly agnosticConfig: AgnosticEngineConfig | null;
  private static readonly MAX_SUBWORKFLOW_DEPTH = 10;

  constructor(
    private readonly deps: WorkflowEngineDeps,
    private readonly logger: SecureLogger = deps.logger
  ) {
    this.storage = deps.storage;
    this.subAgentManager = deps.subAgentManager ?? null;
    this.swarmManager = deps.swarmManager ?? null;
    this.auditChain = deps.auditChain ?? null;
    this.runs = new RunningRuns(
      async (runId) => (await this.storage.getRun(runId))?.status === 'cancelled'
    );
    this.cicdConfig = deps.cicdConfig ?? null;
    this.councilManager = deps.councilManager ?? null;
    this.agnosticConfig = deps.agnosticConfig ?? null;
    // Validate external URLs at construction time to prevent SSRF
    if (this.agnosticConfig?.url) {
      assertPublicUrl(this.agnosticConfig.url, 'Agnostic platform URL');
    }
  }

  // Asked for when a step needs them: the gateway makes these after the workflows

  private get dataCurationManager(): DataCurationManager | null {
    return this.deps.dataCurationManager ?? null;
  }
  private get distillationManager(): DistillationManager | null {
    return this.deps.distillationManager ?? null;
  }
  private get finetuneManager(): FinetuneManager | null {
    return this.deps.finetuneManager ?? null;
  }
  private get evaluationManager(): EvaluationManager | null {
    return this.deps.evaluationManager ?? null;
  }
  private get approvalManager(): PipelineApprovalManager | null {
    return this.deps.approvalManager ?? null;
  }
  private get lineageStorage(): PipelineLineageStorage | null {
    return this.deps.lineageStorage ?? null;
  }
  private get alertManager(): AlertManager | null {
    return this.deps.alertManager ?? null;
  }

  // ── Public API ────────────────────────────────────────────────

  /** @param partOf The step that runs this one as a sub-workflow. */
  async execute(
    run: WorkflowRun,
    definition: WorkflowDefinition,
    partOf?: WorkflowEngineContext
  ): Promise<void> {
    await this.runs.supervise(run.id, partOf?.signal, (signal) =>
      this.executeRun(run, definition, {
        steps: {},
        input: run.input ?? {},
        signal,
        depth: partOf ? (partOf.depth ?? 0) + 1 : 0,
        notTaken: new Set(),
      })
    );
  }

  /** End the work of a run at once, if it is this gateway that does it. */
  cancel(runId: string): void {
    this.runs.cancel(runId);
  }

  private async executeRun(
    run: WorkflowRun,
    definition: WorkflowDefinition,
    ctx: WorkflowEngineContext
  ): Promise<void> {
    const startTime = Date.now();
    // Nothing is updated if the run was cancelled before it began
    const started = await this.storage.updateRun(run.id, {
      status: 'running',
      startedAt: startTime,
    });
    if (started === null) return;
    this.logger.info({ runId: run.id, workflowId: definition.id }, 'Workflow run started');

    try {
      const tiers = this.topologicalSort(definition.steps);

      const MAX_PARALLEL_STEPS = 20;
      for (const tier of tiers) {
        // Batch parallel execution to prevent resource exhaustion
        for (let i = 0; i < tier.length; i += MAX_PARALLEL_STEPS) {
          ctx.signal?.throwIfAborted();
          const batch = tier.slice(i, i + MAX_PARALLEL_STEPS);
          await Promise.all(
            batch.map((stepId) => this.executeStep(stepId, definition, ctx, run.id))
          );
        }
      }

      ctx.signal?.throwIfAborted();
      const lastOutput = this.buildOutput(ctx);
      await this.storage.updateRun(run.id, {
        status: 'completed',
        output: lastOutput,
        completedAt: Date.now(),
      });

      this.logger.info({ runId: run.id }, 'Workflow run completed');

      emitJobCompletion(
        this.alertManager,
        {
          jobType: 'workflow',
          status: 'completed',
          jobId: run.id,
          jobName: definition.name,
          durationMs: Date.now() - startTime,
        },
        this.logger
      );
    } catch (err) {
      if (ctx.signal?.aborted) {
        // The database says so already, unless it is the run around this one that was cancelled
        await this.storage.updateRun(run.id, { status: 'cancelled', completedAt: Date.now() });
        this.logger.info({ runId: run.id }, 'Workflow run cancelled');
        return;
      }
      const error = errorToString(err);
      await this.storage.updateRun(run.id, {
        status: 'failed',
        error,
        completedAt: Date.now(),
      });
      this.logger.error({ runId: run.id, error }, 'Workflow run failed');

      emitJobCompletion(
        this.alertManager,
        {
          jobType: 'workflow',
          status: 'failed',
          jobId: run.id,
          jobName: definition.name,
          durationMs: Date.now() - startTime,
        },
        this.logger
      );
    }
  }

  // ── Topological Sort (Kahn's algorithm) ──────────────────────

  private topologicalSort(steps: WorkflowStep[]): string[][] {
    try {
      return szal.topologicalSort(
        steps.map((s) => ({
          id: s.id,
          dependsOn: s.dependsOn,
          triggerMode: s.triggerMode,
        }))
      );
    } catch {
      // szal throws on cycle — convert to WorkflowCycleError
      const cycleSteps = steps.map((s) => s.id);
      throw new WorkflowCycleError(cycleSteps);
    }
  }

  // ── Step Execution ────────────────────────────────────────────

  private async executeStep(
    stepId: string,
    definition: WorkflowDefinition,
    ctx: WorkflowEngineContext,
    runId: string
  ): Promise<void> {
    const step = definition.steps.find((s) => s.id === stepId);
    if (!step) return;

    // The way a condition did not choose, up to where another way joins it
    const { notTaken } = ctx;
    if (
      notTaken &&
      (notTaken.has(stepId) ||
        (step.dependsOn.length > 0 && step.dependsOn.every((depId) => notTaken.has(depId))))
    ) {
      notTaken.add(stepId);
      await this.skipStep(step, ctx, runId);
      return;
    }

    // For 'any' trigger mode: skip if no dep completed (all failed/skipped)
    if (step.triggerMode === 'any' && step.dependsOn.length > 0) {
      const anyDepCompleted = step.dependsOn.some(
        (depId) => ctx.steps[depId]?.status === 'completed'
      );
      if (!anyDepCompleted) {
        await this.skipStep(step, ctx, runId);
        return;
      }
    }

    // Evaluate optional condition — skip if falsy
    if (step.condition) {
      try {
        const condResult = this.evaluateCondition(step.condition, ctx);
        if (!condResult) {
          await this.skipStep(step, ctx, runId);
          return;
        }
      } catch {
        ctx.steps[stepId] = { output: null, status: 'skipped' };
        return;
      }
    }

    const stepRun = await this.storage.createStepRun(runId, step.id, step.name, step.type);
    const startedAt = Date.now();
    await this.storage.updateStepRun(stepRun.id, { status: 'running', startedAt });

    let output: unknown = null;
    let error: string | null = null;

    const maxAttempts = step.retryPolicy?.maxAttempts ?? 1;
    const backoffMs = step.retryPolicy?.backoffMs ?? DEFAULT_RETRY_BACKOFF_MS;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        output = await withSpan(
          'secureyeoman.workflow',
          `workflow.step ${step.type}`,
          async (span) => {
            span.setAttribute('workflow.id', definition.id);
            span.setAttribute('workflow.run_id', runId);
            span.setAttribute('workflow.step_id', step.id);
            span.setAttribute('workflow.step_name', step.name);
            span.setAttribute('workflow.step_type', step.type);
            span.setAttribute('workflow.attempt', attempt + 1);
            const result = await this.dispatchStep(step, ctx, runId, definition.id);
            span.setAttribute('workflow.step_status', 'completed');
            return result;
          }
        );

        // ── Output schema validation (Phase 54 + Phase 83 strict mode) ──────
        const stepCfg = step.config as Record<string, unknown> | undefined;
        const stepOutputSchema = stepCfg?.outputSchema;
        const outputSchemaMode = (stepCfg?.outputSchemaMode as string | undefined) ?? 'audit';
        if (stepOutputSchema != null && output != null) {
          const schemaValidation = _outputSchemaValidator.validate(
            output,
            stepOutputSchema as Record<string, unknown>
          );
          if (!schemaValidation.valid) {
            this.logger.warn(
              {
                stepId: step.id,
                stepName: step.name,
                errors: schemaValidation.errors,
              },
              'Step output schema violation'
            );
            void this.auditChain
              ?.record({
                event: 'step_output_schema_violation',
                level: 'warn',
                message: `Step "${step.name}" output failed schema validation`,
                metadata: {
                  stepId: step.id,
                  errorCount: schemaValidation.errors.length,
                  errors: schemaValidation.errors.map((e) => `${e.path}: ${e.message}`),
                },
              })
              .catch((err: unknown) => {
                this.logger.warn({ err }, 'Failed to record step_output_schema_violation audit');
              });
            if (outputSchemaMode === 'strict') {
              throw new Error(
                `Step "${step.id}" output failed schema validation (${schemaValidation.errors.length} error(s)): ` +
                  schemaValidation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')
              );
            }
          }
        }

        error = null;
        break;
      } catch (err) {
        error = errorToString(err);
        if (ctx.signal?.aborted) break;
        this.logger.warn(
          {
            stepId: step.id,
            attempt: attempt + 1,
            maxAttempts,
            error,
          },
          'Step execution failed'
        );
        if (attempt < maxAttempts - 1) {
          await sleep(backoffMs * (attempt + 1), ctx.signal).catch(() => undefined);
          if (ctx.signal?.aborted) break;
        }
      }
    }

    const completedAt = Date.now();
    const durationMs = completedAt - startedAt;

    if (error !== null) {
      // Handle onError policy; a cancelled run ends whatever the step says
      switch (ctx.signal?.aborted ? 'fail' : step.onError) {
        case 'continue':
          ctx.steps[stepId] = { output: null, status: 'failed' };
          await this.storage.updateStepRun(stepRun.id, {
            status: 'failed',
            error,
            completedAt,
            durationMs,
          });
          break;
        case 'skip':
          ctx.steps[stepId] = { output: null, status: 'skipped' };
          await this.storage.updateStepRun(stepRun.id, {
            status: 'skipped',
            completedAt,
            durationMs,
          });
          break;
        case 'fallback':
          ctx.steps[stepId] = { output: null, status: 'failed' };
          await this.storage.updateStepRun(stepRun.id, {
            status: 'failed',
            error,
            completedAt,
            durationMs,
          });
          // Queue fallback step — will be picked up in next tier if caller handles it
          if (step.fallbackStepId) {
            await this.executeStep(step.fallbackStepId, definition, ctx, runId);
          }
          break;
        default:
          // 'fail' — rethrow to abort the workflow
          await this.storage.updateStepRun(stepRun.id, {
            status: 'failed',
            error,
            completedAt,
            durationMs,
          });
          throw new Error(`Step "${step.id}" failed: ${error}`);
      }
    } else {
      ctx.steps[stepId] = { output, status: 'completed' };
      if (step.type === 'condition') this.takeBranch(step, output ? 'true' : 'false', ctx);
      const outputRecord =
        output !== null && output !== undefined
          ? { result: typeof output === 'string' ? output : JSON.stringify(output) }
          : null;
      await this.storage.updateStepRun(stepRun.id, {
        status: 'completed',
        output: outputRecord,
        completedAt,
        durationMs,
      });
    }
  }

  private async skipStep(
    step: WorkflowStep,
    ctx: WorkflowEngineContext,
    runId: string
  ): Promise<void> {
    ctx.steps[step.id] = { output: null, status: 'skipped' };
    if (step.type === 'condition') this.takeBranch(step, null, ctx);
    const stepRun = await this.storage.createStepRun(runId, step.id, step.name, step.type);
    await this.storage.updateStepRun(stepRun.id, { status: 'skipped' });
  }

  /** Leave out the step that a condition does not go on with; both if it was not asked. */
  private takeBranch(
    { config }: WorkflowStep,
    result: 'true' | 'false' | null,
    ctx: WorkflowEngineContext
  ): void {
    const branches = { true: config.trueBranchStepId, false: config.falseBranchStepId };
    for (const stepId of Object.values(branches)) {
      if (typeof stepId === 'string' && stepId && (!result || stepId !== branches[result])) {
        ctx.notTaken?.add(stepId);
      }
    }
  }

  // ── Step Dispatchers ──────────────────────────────────────────

  private async dispatchStep(
    step: WorkflowStep,
    ctx: WorkflowEngineContext,
    runId: string,
    workflowId: string
  ): Promise<unknown> {
    const cfg = step.config;

    switch (step.type) {
      case 'agent': {
        // Deterministic dispatch: if step.config.deterministic is true and a command
        // is specified, execute it directly and skip AI routing on success.
        if (cfg.deterministic && cfg.command) {
          try {
            const cmdStr = String(cfg.command);
            const parts = cmdStr.split(/\s+/).filter(Boolean);
            const ALLOWED_DETERMINISTIC_CMDS = new Set([
              'echo',
              'date',
              'curl',
              'jq',
              'python3',
              'node',
            ]);
            if (!ALLOWED_DETERMINISTIC_CMDS.has(parts[0]!)) {
              throw new Error(
                `Deterministic command '${parts[0]}' is not in the allowed commands list`
              );
            }
            const { exitCode, stdout, stderr } = await this.runCode(
              'shell',
              // In quotes, so that the shell only starts the program
              parts.map((part) => `'${part.replaceAll("'", `'\\''`)}'`).join(' '),
              Number(cfg.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS),
              workflowId,
              ctx
            );
            if (exitCode !== 0) throw new Error(`Exit code ${exitCode}: ${stderr}`);
            return stdout;
          } catch (err) {
            ctx.signal?.throwIfAborted();
            this.logger.warn(
              {
                stepId: step.id,
                command: String(cfg.command),
                error: errorToString(err),
              },
              'Deterministic command failed, falling through to agent dispatch'
            );
            // Fall through to normal agent dispatch
          }
        }

        if (!this.subAgentManager) {
          throw new Error('SubAgentManager not available for agent step');
        }
        const profile = this.resolveTemplate(String(cfg.profile ?? ''), ctx);
        const task = this.resolveTemplate(String(cfg.taskTemplate ?? ''), ctx);
        const contextStr = cfg.contextTemplate
          ? this.resolveTemplate(String(cfg.contextTemplate), ctx)
          : undefined;
        const result = await this.subAgentManager.delegate(
          {
            profile,
            task,
            context: contextStr,
            modelOverride: cfg.modelOverride ? String(cfg.modelOverride) : undefined,
            maxTokenBudget: cfg.maxTokenBudget ? Number(cfg.maxTokenBudget) : undefined,
          },
          { signal: ctx.signal }
        );
        this.assertCompleted(`The agent "${profile}"`, result);
        return result.result ?? null;
      }

      case 'tool':
      case 'mcp':
        return this.callTool(cfg, ctx);

      case 'condition': {
        const expr = String(cfg.expression ?? 'false');
        return this.evaluateCondition(expr, ctx);
      }

      case 'transform': {
        const template = String(cfg.outputTemplate ?? '');
        return this.resolveTemplate(template, ctx);
      }

      case 'resource':
        return this.storeResource(step, workflowId, ctx);

      case 'webhook': {
        const url = this.resolveTemplate(String(cfg.url ?? ''), ctx);
        assertPublicUrl(url, 'Webhook URL');
        const method = String(cfg.method ?? 'POST').toUpperCase();
        const body = cfg.bodyTemplate ? this.resolveText(String(cfg.bodyTemplate), ctx) : undefined;
        // Use null-prototype object to prevent prototype pollution from user-supplied header keys
        const headers: Record<string, string> = Object.create(null) as Record<string, string>;
        headers['Content-Type'] = 'application/json';
        if (cfg.headersTemplate) {
          try {
            const resolvedHeaders = this.resolveTemplate(String(cfg.headersTemplate), ctx);
            const parsed = JSON.parse(resolvedHeaders) as Record<string, unknown>;
            for (const key of Object.keys(parsed)) {
              headers[key] = String(parsed[key]);
            }
          } catch {
            // ignore malformed headers template
          }
        }
        const response = await fetch(url, {
          method,
          headers,
          body: body ?? undefined,
          signal: within(WEBHOOK_TIMEOUT_MS, ctx),
        });
        // Cap response to 10 MB to prevent memory exhaustion
        const responseText = await response.text();
        if (responseText.length > MAX_WEBHOOK_RESPONSE_BYTES) {
          throw new Error(`Webhook response too large (${responseText.length} bytes)`);
        }
        return { status: response.status, body: responseText };
      }

      case 'subworkflow': {
        if ((ctx.depth ?? 0) >= WorkflowEngine.MAX_SUBWORKFLOW_DEPTH) {
          throw new Error(
            `Subworkflow nesting depth exceeds limit (${WorkflowEngine.MAX_SUBWORKFLOW_DEPTH})`
          );
        }
        const subWorkflowId = String(cfg.workflowId ?? '');
        const subDefinition = await this.storage.getDefinition(subWorkflowId);
        if (!subDefinition) {
          throw new Error(`Sub-workflow not found: ${subWorkflowId}`);
        }
        const subInput: Record<string, unknown> = cfg.inputTemplate
          ? { data: this.resolveTemplate(String(cfg.inputTemplate), ctx) }
          : {};
        const subRun = await this.storage.createRun(
          subDefinition.id,
          subDefinition.name,
          subInput,
          'subworkflow'
        );
        await this.execute(subRun, subDefinition, ctx);
        const updatedSubRun = await this.storage.getRun(subRun.id);
        if (updatedSubRun) {
          this.assertCompleted(`The sub-workflow "${subDefinition.name}"`, updatedSubRun);
        }
        return updatedSubRun?.output ?? null;
      }

      case 'swarm': {
        if (!this.swarmManager) {
          throw new Error('SwarmManager not available for swarm step');
        }
        const templateId = String(cfg.templateId ?? '');
        const task = this.resolveTemplate(String(cfg.taskTemplate ?? ''), ctx);
        const context = cfg.contextTemplate
          ? this.resolveTemplate(String(cfg.contextTemplate), ctx)
          : undefined;
        const tokenBudget = cfg.tokenBudget ? Number(cfg.tokenBudget) : undefined;
        const swarmResult = await this.swarmManager.executeSwarm(
          {
            templateId,
            task,
            context,
            tokenBudget,
            initiatedBy: 'workflow',
          },
          ctx.signal
        );
        this.assertCompleted('The swarm', swarmResult);
        return swarmResult.result ?? null;
      }

      case 'council': {
        if (!this.councilManager) {
          throw new Error('CouncilManager not available for council step');
        }
        const councilTemplateId = String(cfg.templateId ?? '');
        const councilTopic = this.resolveTemplate(String(cfg.topicTemplate ?? ''), ctx);
        const councilContext = cfg.contextTemplate
          ? this.resolveTemplate(String(cfg.contextTemplate), ctx)
          : undefined;
        const councilBudget = cfg.tokenBudget ? Number(cfg.tokenBudget) : undefined;
        const councilMaxRounds = cfg.maxRounds ? Number(cfg.maxRounds) : undefined;
        const councilResult = await this.councilManager.convene(
          {
            templateId: councilTemplateId,
            topic: councilTopic,
            context: councilContext,
            tokenBudget: councilBudget,
            maxRounds: councilMaxRounds,
            initiatedBy: 'workflow',
          },
          ctx.signal
        );
        this.assertCompleted('The council', {
          status: councilResult.status,
          error: councilResult.decision,
        });
        return councilResult.decision ?? null;
      }

      // ── ML Pipeline step types (Phase 73) ────────────────────────

      case 'data_curation': {
        if (!this.dataCurationManager) {
          throw new Error('DataCurationManager not available for data_curation step');
        }
        const rawOutputDir = this.resolveTemplate(
          String(cfg.outputDir ?? CURATED_DATASETS_DIR),
          ctx
        );
        const outputDir = pathInside(CURATED_DATASETS_DIR, rawOutputDir);
        const personalityIdsRaw = cfg.personalityIds;
        const personalityIds = Array.isArray(personalityIdsRaw)
          ? (personalityIdsRaw as string[])
          : personalityIdsRaw
            ? [this.resolveTemplate(String(personalityIdsRaw), ctx)]
            : undefined;
        const descriptor = await this.dataCurationManager.curateDataset({
          outputDir,
          personalityIds,
          minTurns: cfg.minTurns != null ? Number(cfg.minTurns) : undefined,
          maxConversations: cfg.maxConversations != null ? Number(cfg.maxConversations) : undefined,
          fromTs: cfg.fromTs != null ? Number(cfg.fromTs) : undefined,
          toTs: cfg.toTs != null ? Number(cfg.toTs) : undefined,
        });
        // Record lineage
        if (this.lineageStorage) {
          await this.lineageStorage.recordDataset(runId, workflowId, {
            datasetId: descriptor.datasetId,
            path: descriptor.path,
            sampleCount: descriptor.sampleCount,
            filters: descriptor.filters,
            snapshotAt: descriptor.snapshotAt,
          });
        }
        return descriptor;
      }

      case 'training_job': {
        const jobType = String(cfg.jobType ?? 'finetune') as 'distillation' | 'finetune';
        const jobId = this.resolveTemplate(String(cfg.jobId ?? ''), ctx);
        const timeoutMs = Number(cfg.timeoutMs ?? 3_600_000); // 1h default
        const pollIntervalMs = Number(cfg.pollIntervalMs ?? 30_000); // 30s default

        if (jobType === 'finetune') {
          if (!this.finetuneManager) {
            throw new Error('FinetuneManager not available for training_job step');
          }
          const job = await this.finetuneManager.getJob(jobId);
          if (!job) throw new Error(`Finetune job not found: ${jobId}`);
          const started = job.status === 'pending';
          if (started) {
            await this.finetuneManager.startJob(jobId);
          }
          const finalJob = await this.pollUntilDone(
            () => this.finetuneManager!.getJob(jobId).then((j) => j?.status ?? 'failed'),
            ['complete', 'failed', 'cancelled'],
            timeoutMs,
            pollIntervalMs,
            ctx.signal
          ).catch(async (err: unknown) => {
            // Nobody but this run wants the training that it started
            if (started && ctx.signal?.aborted) await this.finetuneManager!.cancelJob(jobId);
            throw err;
          });
          const finalStatus = await this.finetuneManager.getJob(jobId);
          if (finalJob === 'failed' || finalJob === 'cancelled') {
            throw new Error(
              `Finetune job ${jobId} ended with status: ${finalJob} — ${finalStatus?.errorMessage ?? ''}`
            );
          }
          if (this.lineageStorage) {
            await this.lineageStorage.recordTrainingJob(runId, workflowId, {
              jobId,
              jobType: 'finetune',
              jobStatus: finalJob,
            });
          }
          return {
            jobId,
            jobType: 'finetune',
            status: finalJob,
            adapterPath: finalStatus?.adapterPath ?? null,
            experimentId: jobId,
          };
        } else {
          // distillation
          if (!this.distillationManager) {
            throw new Error('DistillationManager not available for training_job step');
          }
          const job = await this.distillationManager.getJob(jobId);
          if (!job) throw new Error(`Distillation job not found: ${jobId}`);
          // Distillation job must be started externally (requires teacher client)
          // This step just polls for completion.
          const finalStatus = await this.pollUntilDone(
            () => this.distillationManager!.getJob(jobId).then((j) => j?.status ?? 'failed'),
            ['complete', 'failed', 'cancelled'],
            timeoutMs,
            pollIntervalMs,
            ctx.signal
          );
          if (finalStatus === 'failed' || finalStatus === 'cancelled') {
            const j = await this.distillationManager.getJob(jobId);
            throw new Error(
              `Distillation job ${jobId} ended with status: ${finalStatus} — ${j?.errorMessage ?? ''}`
            );
          }
          const finalJob = await this.distillationManager.getJob(jobId);
          if (this.lineageStorage) {
            await this.lineageStorage.recordTrainingJob(runId, workflowId, {
              jobId,
              jobType: 'distillation',
              jobStatus: finalStatus,
            });
          }
          return {
            jobId,
            jobType: 'distillation',
            status: finalStatus,
            outputPath: finalJob?.outputPath ?? null,
            experimentId: jobId,
          };
        }
      }

      case 'evaluation': {
        if (!this.evaluationManager) {
          throw new Error('EvaluationManager not available for evaluation step');
        }
        const datasetPath = cfg.datasetPath
          ? this.resolveTemplate(String(cfg.datasetPath), ctx)
          : undefined;
        const maxSamples = cfg.maxSamples != null ? Number(cfg.maxSamples) : undefined;
        // Inline samples if provided
        const samplesRaw = cfg.samples;
        const samples = Array.isArray(samplesRaw)
          ? (samplesRaw as { prompt: string; gold: string }[])
          : undefined;
        if (!datasetPath && (!samples || samples.length === 0)) {
          throw new Error('evaluation step requires either cfg.datasetPath or cfg.samples');
        }
        // Model function: use webhook-style call to a local model endpoint if provided
        const modelEndpoint = cfg.modelEndpoint
          ? this.resolveTemplate(String(cfg.modelEndpoint), ctx)
          : null;
        if (modelEndpoint) assertPublicUrl(modelEndpoint, 'Model endpoint URL');
        const modelFn = async (prompt: string): Promise<string> => {
          if (!modelEndpoint) return '(no model endpoint configured)';
          const response = await fetch(modelEndpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt }),
            signal: within(60_000, ctx),
          });
          const json = (await response.json()) as { response?: string; text?: string };
          return json.response ?? json.text ?? '';
        };
        const result = await untilAborted(
          this.evaluationManager.runEvaluation({
            samples,
            datasetPath,
            maxSamples,
            modelFn,
          }),
          ctx.signal
        );
        if (this.lineageStorage) {
          // Filter out undefined optional metrics before storing (Record<string, number> contract)
          const definedMetrics: Record<string, number> = {};
          for (const [k, v] of Object.entries(result.metrics)) {
            if (typeof v === 'number') definedMetrics[k] = v;
          }
          await this.lineageStorage.recordEvaluation(runId, workflowId, {
            evalId: result.evalId,
            metrics: definedMetrics,
            completedAt: result.completedAt,
          });
        }
        return result;
      }

      case 'conditional_deploy': {
        // Read the metric value from context (e.g. {{steps.eval.output.metrics.char_similarity}})
        const metricPath = String(cfg.metricPath ?? '');
        const metricValueStr = this.resolveTemplate(`{{${metricPath}}}`, ctx);
        const metricValue = parseFloat(metricValueStr);
        const threshold = Number(cfg.threshold ?? 0.5);
        const modelVersion = cfg.modelVersion
          ? this.resolveTemplate(String(cfg.modelVersion), ctx)
          : '';
        const personalityId = cfg.personalityId
          ? this.resolveTemplate(String(cfg.personalityId), ctx)
          : '';
        const jobId = cfg.jobId ? this.resolveTemplate(String(cfg.jobId), ctx) : '';
        let ollamaUrl = 'http://ollama:11434';
        if (cfg.ollamaUrl) {
          ollamaUrl = this.resolveTemplate(String(cfg.ollamaUrl), ctx);
          assertPublicUrl(ollamaUrl, 'Ollama URL');
        }

        const passes = !isNaN(metricValue) && metricValue >= threshold;
        this.logger.info(
          {
            metricPath,
            metricValue,
            threshold,
            passes,
          },
          'conditional_deploy: evaluating threshold'
        );

        if (passes) {
          // Attempt to register fine-tuned adapter with Ollama if finetuneManager available
          if (this.finetuneManager && jobId) {
            try {
              await this.finetuneManager.registerWithOllama(jobId, ollamaUrl);
              this.logger.info({ jobId }, 'conditional_deploy: registered adapter with Ollama');
            } catch (err) {
              this.logger.warn(
                {
                  error: errorToString(err),
                },
                'conditional_deploy: Ollama registration failed (non-fatal)'
              );
            }
          }
          if (this.lineageStorage && (modelVersion || jobId)) {
            await this.lineageStorage.recordDeployment(runId, workflowId, {
              modelVersion: modelVersion || jobId,
              personalityId,
              deployedAt: Date.now(),
            });
          }
          return { deployed: true, metricValue, threshold, modelVersion, personalityId };
        } else {
          const reason = `Metric ${metricValue.toFixed(4)} < threshold ${threshold}`;
          this.logger.info({ reason }, 'conditional_deploy: threshold not met, skipping deploy');
          return { deployed: false, metricValue, threshold, reason };
        }
      }

      case 'human_approval': {
        if (!this.approvalManager) {
          throw new Error('ApprovalManager not available for human_approval step');
        }
        const timeoutMs = Number(cfg.timeoutMs ?? 86_400_000); // 24h default
        // Build report from context
        const reportTemplate = cfg.reportTemplate
          ? this.resolveTemplate(String(cfg.reportTemplate), ctx)
          : null;
        let report: Record<string, unknown> | undefined;
        if (reportTemplate) {
          try {
            report = JSON.parse(reportTemplate) as Record<string, unknown>;
          } catch {
            report = { summary: reportTemplate };
          }
        }
        const request = await this.approvalManager.createRequest({
          workflowRunId: runId,
          stepId: step.id,
          report,
          timeoutMs,
        });
        this.logger.info(
          {
            requestId: request.id,
            runId,
            timeoutMs,
          },
          'human_approval: approval request created, waiting for decision'
        );
        // Block until approved/rejected/timed-out
        await this.approvalManager.waitForDecision(request.id, ctx.signal);
        return { approved: true, requestId: request.id };
      }

      case 'ci_trigger': {
        // Fire a CI/CD job and return immediately with the queued run info.
        const provider = String(cfg.provider ?? 'github-actions');
        const owner = this.resolveTemplate(String(cfg.owner ?? ''), ctx);
        const repo = this.resolveTemplate(String(cfg.repo ?? ''), ctx);
        const ref = this.resolveTemplate(String(cfg.ref ?? 'main'), ctx);
        const workflowId = this.resolveTemplate(String(cfg.workflowId ?? ''), ctx);
        const inputsRaw = cfg.inputs ? this.resolveTemplate(JSON.stringify(cfg.inputs), ctx) : '{}';
        let inputs: Record<string, string> = {};
        try {
          inputs = JSON.parse(inputsRaw) as Record<string, string>;
        } catch {
          this.logger.warn(
            { inputsRaw, stepId: step.id },
            'ci_trigger: inputs JSON parse failed, using empty'
          );
        }

        this.logger.info(
          {
            provider,
            owner,
            repo,
            ref,
            workflowId,
          },
          'ci_trigger: dispatching CI job'
        );

        if (provider === 'github-actions') {
          const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(workflowId)}`;
          // GitHub answers with no run id, so the job is the first new run after the last one
          const listRuns = async (): Promise<{ id: number; html_url: string }[]> => {
            const branch = encodeURIComponent(ref.replace(/^refs\/(heads|tags)\//, ''));
            const list = await this.githubFetch(
              `${base}/runs?event=workflow_dispatch&branch=${branch}&per_page=30`,
              ctx
            );
            if (!list.ok) {
              const errBody = (await list.text()).slice(0, CI_ERROR_BODY_LIMIT);
              throw new Error(`GitHub Actions runs cannot be read (${list.status}): ${errBody}`);
            }
            return ((await list.json()) as { workflow_runs?: never[] }).workflow_runs ?? [];
          };
          const lastId = Math.max(0, ...(await listRuns()).map(({ id }) => id));
          const res = await this.githubFetch(`${base}/dispatches`, ctx, { ref, inputs });
          if (!res.ok) {
            const errBody = (await res.text()).slice(0, CI_ERROR_BODY_LIMIT);
            throw new Error(`GitHub Actions dispatch failed (${res.status}): ${errBody}`);
          }
          const deadline = Date.now() + CI_RUN_APPEARS_WITHIN_MS;
          let run: { id: number; html_url: string } | undefined;
          while (!run && Date.now() < deadline) {
            await sleep(CI_RUN_POLL_INTERVAL_MS, ctx.signal);
            // The job has started: a list that cannot be read must not make a retry start another
            const runs = await listRuns().catch(() => []);
            run = runs
              .filter(({ id }) => id > lastId && !this.triggeredCiRuns.has(id))
              .sort((a, b) => a.id - b.id)[0];
          }
          if (run) this.triggeredCiRuns.add(run.id);
          if (!run) {
            this.logger.warn({ stepId: step.id }, 'ci_trigger: GitHub shows no run of the job');
          }
          return {
            runId: run ? String(run.id) : null,
            url:
              run?.html_url ??
              `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions`,
            status: 'queued',
            provider,
            owner,
            repo,
            ref,
            workflowId,
          };
        }

        if (provider === 'gitlab') {
          const gitlabUrl = (this.cicdConfig?.gitlabUrl ?? 'https://gitlab.com').replace(/\/$/, '');
          const gitlabToken = this.cicdConfig?.gitlabToken;
          const headers: Record<string, string> = { 'Content-Type': 'application/json' };
          if (gitlabToken) headers['PRIVATE-TOKEN'] = gitlabToken;
          const projectId = this.resolveTemplate(String(cfg.projectId ?? ''), ctx);
          const variables = inputs;
          const variableList = Object.entries(variables).map(([key, value]) => ({ key, value }));
          const res = await fetch(
            `${gitlabUrl}/api/v4/projects/${encodeURIComponent(projectId)}/pipeline`,
            {
              method: 'POST',
              headers,
              body: JSON.stringify({ ref, variables: variableList }),
              signal: within(CI_FETCH_TIMEOUT_MS, ctx),
            }
          );
          if (!res.ok) {
            const errBody = (await res.text()).slice(0, CI_ERROR_BODY_LIMIT);
            throw new Error(`GitLab pipeline trigger failed (${res.status}): ${errBody}`);
          }
          const data = (await res.json()) as { id: number; web_url: string };
          return {
            runId: String(data.id),
            url: data.web_url,
            status: 'queued',
            provider,
            projectId,
            ref,
          };
        }

        throw new Error(
          `ci_trigger: unsupported provider "${provider}". Supported: github-actions, gitlab`
        );
      }

      case 'ci_wait': {
        // Poll a CI run until it reaches a terminal state.
        const provider = String(cfg.provider ?? 'github-actions');
        const runId = this.resolveTemplate(String(cfg.runId ?? ''), ctx);
        const pollMs = Number(cfg.pollIntervalMs ?? DEFAULT_CI_POLL_INTERVAL_MS);
        const timeoutMs = Number(cfg.timeoutMs ?? 1_800_000); // 30 min default

        if (!runId) throw new Error('ci_wait: runId is empty, so there is no CI run to wait for');

        this.logger.info({ provider, runId, pollMs, timeoutMs }, 'ci_wait: polling CI run');

        const deadline = Date.now() + timeoutMs;
        const startedAt = Date.now();
        // No use to wait for a run that is not there, or that the token may not see
        const assertReadable = (res: Response): void => {
          if ([400, 401, 404].includes(res.status)) {
            throw new Error(`ci_wait: ${provider} run ${runId} cannot be read (${res.status})`);
          }
        };

        if (provider === 'github-actions') {
          const owner = this.resolveTemplate(String(cfg.owner ?? ''), ctx);
          const repo = this.resolveTemplate(String(cfg.repo ?? ''), ctx);
          const terminalStatuses = new Set(['completed']);
          while (Date.now() < deadline) {
            const res = await this.githubFetch(
              `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${encodeURIComponent(runId)}`,
              ctx
            );
            assertReadable(res);
            if (res.ok) {
              const data = (await res.json()) as {
                status: string;
                conclusion: string;
                logs_url?: string;
                html_url: string;
              };
              if (terminalStatuses.has(data.status)) {
                return {
                  runId,
                  status: data.status,
                  conclusion: data.conclusion,
                  logs_url: data.logs_url ?? data.html_url,
                  durationMs: Date.now() - startedAt,
                };
              }
            }
            await sleep(pollMs, ctx.signal);
          }
          throw new Error(
            `ci_wait: GitHub Actions run ${runId} did not complete within ${timeoutMs}ms`
          );
        }

        if (provider === 'gitlab') {
          const gitlabUrl = (this.cicdConfig?.gitlabUrl ?? 'https://gitlab.com').replace(/\/$/, '');
          const gitlabToken = this.cicdConfig?.gitlabToken;
          const projectId = this.resolveTemplate(String(cfg.projectId ?? ''), ctx);
          const headers: Record<string, string> = {};
          if (gitlabToken) headers['PRIVATE-TOKEN'] = gitlabToken;
          const terminalStatuses = new Set(['success', 'failed', 'canceled', 'skipped']);
          while (Date.now() < deadline) {
            const res = await fetch(
              `${gitlabUrl}/api/v4/projects/${encodeURIComponent(projectId)}/pipelines/${encodeURIComponent(runId)}`,
              { headers, signal: within(CI_FETCH_TIMEOUT_MS, ctx) }
            );
            assertReadable(res);
            if (res.ok) {
              const data = (await res.json()) as { status: string; web_url: string };
              if (terminalStatuses.has(data.status)) {
                return {
                  runId,
                  status: data.status,
                  conclusion: data.status,
                  logs_url: data.web_url,
                  durationMs: Date.now() - startedAt,
                };
              }
            }
            await sleep(pollMs, ctx.signal);
          }
          throw new Error(
            `ci_wait: GitLab pipeline ${runId} did not complete within ${timeoutMs}ms`
          );
        }

        throw new Error(
          `ci_wait: unsupported provider "${provider}". Supported: github-actions, gitlab`
        );
      }

      case 'diagram_generation': {
        const diagramType = String(cfg.diagramType ?? 'architecture');
        const descTemplate = String(cfg.descriptionTemplate ?? '');
        const description = this.resolveTemplate(descTemplate, ctx);
        const style = String(cfg.style ?? 'minimal');
        const format = String(cfg.format ?? 'svg');

        this.logger.info('diagram_generation: delegating to MCP excalidraw tools');

        // The diagram_generation step stores its config for downstream
        // consumption. Actual scene generation is handled by the agent step
        // preceding this one (which calls excalidraw_from_description).
        // This step acts as a typed config container for workflow orchestration.
        return {
          diagramType,
          description,
          style,
          format,
          toolChain: ['excalidraw_from_description', 'excalidraw_validate', 'excalidraw_render'],
        };
      }

      case 'document_analysis': {
        const analysisType = String(cfg.analysisType ?? 'summary');
        const docTemplate = String(cfg.documentTemplate ?? '');
        const document = this.resolveTemplate(docTemplate, ctx);
        const outputFormat = String(cfg.outputFormat ?? 'markdown');

        this.logger.info('document_analysis: delegating to PDF analysis tools');

        return {
          analysisType,
          document,
          outputFormat,
          toolChain: ['pdf_extract_text', 'pdf_extract_pages', 'pdf_analyze', 'pdf_summarize'],
        };
      }

      // ── Agnostic Crew Delegation ──────────────────────────────────────
      case 'agnostic_crew': {
        const preset = this.resolveTemplate(String(cfg.preset ?? ''), ctx);
        const title = this.resolveTemplate(String(cfg.title ?? step.name), ctx);
        const description = this.resolveTemplate(String(cfg.description ?? ''), ctx);
        const priority = String(cfg.priority ?? 'medium');
        const process = String(cfg.process ?? 'sequential');

        // Try native agnosai execution first (no HTTP round-trip)
        const nativeAgnosai = await import('../native/agnosai.js').catch(() => null);
        if (nativeAgnosai) {
          const crewSpec = JSON.stringify({
            name: title,
            agents: [
              {
                agent_key: preset || 'default',
                role: preset || 'agent',
                goal: description || title,
                tools: [],
              },
            ],
            tasks: [
              {
                description: description || title,
                priority: priority === 'high' ? 3 : priority === 'low' ? 1 : 2,
              },
            ],
            process,
          });

          const crewState = await nativeAgnosai.runCrew(crewSpec);
          if (crewState) {
            this.logger.info(
              { preset, title, priority },
              'agnostic_crew: executed via native agnosai'
            );
            return { crewId: crewState.crew_id, status: crewState.status, preset, title };
          }
        }

        // Fallback: HTTP to Agnostic platform
        if (!this.agnosticConfig) {
          throw new Error('agnostic_crew: Agnostic platform not configured and native unavailable');
        }

        const targetUrl = cfg.targetUrl
          ? this.resolveTemplate(String(cfg.targetUrl), ctx)
          : undefined;

        // SSRF guard: validate targetUrl is a public URL before forwarding to Agnostic
        if (targetUrl) {
          assertPublicUrl(targetUrl);
        }

        this.logger.info(
          { preset, title, priority },
          'agnostic_crew: submitting crew to Agnostic platform via HTTP'
        );

        const headers = await this.getAgnosticHeaders();
        const body: Record<string, unknown> = {
          title,
          description,
          priority,
          process,
          ...(preset ? { preset } : {}),
          ...(targetUrl ? { target_url: targetUrl } : {}),
        };

        const res = await fetch(`${this.agnosticConfig.url}/api/v1/crews`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(CI_FETCH_TIMEOUT_MS),
        });

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          throw new Error(
            `agnostic_crew: Agnostic API returned ${res.status}: ${errBody.slice(0, CI_ERROR_BODY_LIMIT)}`
          );
        }

        const data = (await res.json()) as { crew_id?: string; id?: string; status?: string };
        const crewId = data.crew_id ?? data.id ?? '';

        return { crewId, status: data.status ?? 'queued', preset, title };
      }

      case 'agnostic_crew_wait': {
        if (!this.agnosticConfig) {
          throw new Error('agnostic_crew_wait: Agnostic platform not configured');
        }
        const crewIdTemplate = String(cfg.crewId ?? '');
        const crewId = this.resolveTemplate(crewIdTemplate, ctx);
        if (!crewId) {
          throw new Error('agnostic_crew_wait: crewId is required');
        }

        const pollIntervalMs = Number(
          cfg.pollIntervalMs ?? this.agnosticConfig.pollIntervalMs ?? 10_000
        );
        const timeoutMs = Number(cfg.timeoutMs ?? this.agnosticConfig.timeoutMs ?? 1_800_000);

        this.logger.info(
          { crewId, pollIntervalMs, timeoutMs },
          'agnostic_crew_wait: polling Agnostic crew until completion'
        );

        const headers = await this.getAgnosticHeaders();
        const startTime = Date.now();

        const finalStatus = await this.pollUntilDone(
          async () => {
            const res = await fetch(`${this.agnosticConfig!.url}/api/v1/crews/${crewId}`, {
              headers,
              signal: AbortSignal.timeout(CI_FETCH_TIMEOUT_MS),
            });
            if (!res.ok) return 'error';
            const data = (await res.json()) as { status?: string };
            return data.status ?? 'unknown';
          },
          ['completed', 'failed', 'cancelled'],
          timeoutMs,
          pollIntervalMs,
          ctx.signal
        );

        // Fetch final results
        const finalRes = await fetch(`${this.agnosticConfig.url}/api/v1/crews/${crewId}`, {
          headers,
          signal: AbortSignal.timeout(CI_FETCH_TIMEOUT_MS),
        });
        const finalData = finalRes.ok
          ? ((await finalRes.json()) as Record<string, unknown>)
          : { status: finalStatus };

        return {
          crewId,
          status: finalStatus,
          results: finalData,
          durationMs: Date.now() - startTime,
        };
      }

      // ── DAG expansion step types (Phase 150) ──────────────────────────

      case 'loop': {
        const maxIterations = Number(cfg.maxIterations ?? 100);
        const conditionExpr = cfg.conditionExpression ? String(cfg.conditionExpression) : undefined;
        const bodyStepIds = Array.isArray(cfg.stepIds) ? (cfg.stepIds as string[]) : [];

        let lastOutput: unknown = null;
        let iterations = 0;

        for (let i = 0; i < maxIterations; i++) {
          // Steps that wait for nothing would leave the gateway no time, not even for the cancel
          await sleep(0, ctx.signal);

          // Check break condition before each iteration (if provided)
          if (conditionExpr && i > 0) {
            const shouldStop = this.evaluateCondition(conditionExpr, ctx);
            if (shouldStop) break;
          }

          // Provide loop metadata in context
          ctx.steps[`${step.id}_iteration`] = {
            output: { index: i, iteration: i + 1 },
            status: 'completed',
          };

          // Execute each body step in order.
          // Body step configs are stored in cfg.stepConfigs keyed by step ID.
          const stepConfigs = (cfg.stepConfigs ?? Object.create(null)) as Record<
            string,
            Record<string, unknown>
          >;
          for (const bodyId of bodyStepIds) {
            const bodyConfig =
              stepConfigs[bodyId] ?? (Object.create(null) as Record<string, unknown>);
            const bodyType = (bodyConfig.type as string) ?? 'transform';
            const refStep = {
              id: `${bodyId}_loop_${i}`,
              type: bodyType as WorkflowStep['type'],
              name: `${bodyId} (iter ${i + 1})`,
              config: bodyConfig,
              dependsOn: [] as string[],
              triggerMode: 'all' as const,
              onError: 'fail' as const,
            };
            lastOutput = await this.dispatchStep(refStep, ctx, runId, workflowId);
            ctx.steps[`${bodyId}_loop_${i}`] = { output: lastOutput, status: 'completed' };
          }

          // If no body steps, just run a transform on the iteration template
          if (bodyStepIds.length === 0 && cfg.bodyTemplate) {
            lastOutput = this.resolveTemplate(String(cfg.bodyTemplate), ctx);
          }

          iterations++;
        }

        return { iterations, lastOutput };
      }

      case 'parallel_map': {
        const inputListPath = String(cfg.inputListPath ?? 'input.items');
        const maxConcurrency = Number(cfg.maxConcurrency ?? 5);

        // Resolve the input list from context
        const listValue = readPath(inputListPath, ctx);

        if (!Array.isArray(listValue)) {
          throw new Error(
            `parallel_map: inputListPath '${inputListPath}' did not resolve to an array`
          );
        }

        const taskTemplate = String(cfg.taskTemplate ?? '{{item}}');
        const items = listValue as unknown[];

        // Process in batches of maxConcurrency
        const results: unknown[] = [];
        for (let i = 0; i < items.length; i += maxConcurrency) {
          const batch = items.slice(i, i + maxConcurrency);
          const batchResults = await Promise.all(
            batch.map(async (item, batchIdx) => {
              const idx = i + batchIdx;
              // Create a temporary context with the current item
              const itemCtx: WorkflowEngineContext = {
                steps: { ...ctx.steps, [`${step.id}_item`]: { output: item, status: 'completed' } },
                input: { ...ctx.input, item, index: idx },
              };
              return this.resolveTemplate(taskTemplate, itemCtx);
            })
          );
          results.push(...batchResults);
        }

        return { results, count: results.length };
      }

      case 'code_execution': {
        const runtime = String(cfg.runtime ?? 'node');
        const code = cfg.codeTemplate
          ? this.resolveTemplate(String(cfg.codeTemplate), ctx)
          : String(cfg.code ?? '');
        const timeoutMs = Number(cfg.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS);

        if (!code.trim()) {
          throw new Error('code_execution: code is empty');
        }
        // Cap code size to prevent resource exhaustion (100KB)
        const MAX_CODE_SIZE = 100_000;
        if (code.length > MAX_CODE_SIZE) {
          throw new Error(`code_execution: code exceeds ${MAX_CODE_SIZE} character limit`);
        }

        const known = CODE_RUNTIMES[runtime];
        if (!known) {
          throw new Error(
            `code_execution: unsupported runtime '${runtime}'. Supported: node, python, shell`
          );
        }

        const result = await this.runCode(known, code, timeoutMs, workflowId, ctx);
        return {
          stdout: result.stdout.trim(),
          stderr: result.stderr,
          exitCode: result.exitCode,
        };
      }

      case 'delay': {
        const durationMs = this.resolveNumber(cfg.durationMs, 'delay: durationMs', ctx);
        const untilTimestamp = this.resolveNumber(cfg.untilTimestamp, 'delay: untilTimestamp', ctx);

        let delayedMs: number;
        if (untilTimestamp) {
          delayedMs = Math.max(0, untilTimestamp - Date.now());
        } else {
          delayedMs = Math.max(0, durationMs);
        }

        // Cap delay at 1 hour to prevent runaway workflows
        const MAX_DELAY_MS = 3_600_000;
        delayedMs = Math.min(delayedMs, MAX_DELAY_MS);

        if (delayedMs > 0) {
          await sleep(delayedMs, ctx.signal);
        }

        return { delayedMs };
      }

      case 'notification': {
        const channel = String(cfg.channel ?? 'webhook');
        const messageTemplate = String(cfg.messageTemplate ?? '');
        const message = this.resolveTemplate(messageTemplate, ctx);
        const recipients = Array.isArray(cfg.recipients) ? (cfg.recipients as string[]) : [];

        if (channel === 'webhook') {
          // Send via webhook — reuse webhook step logic
          const url = this.resolveTemplate(String(cfg.url ?? ''), ctx);
          if (!url) throw new Error('notification: url is required for webhook channel');
          assertPublicUrl(url, 'Notification webhook URL');
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message, recipients, source: 'secureyeoman-workflow' }),
            signal: within(WEBHOOK_TIMEOUT_MS, ctx),
          });
          return { channel, sent: res.ok, status: res.status };
        }

        // For other channels (slack, email, discord, telegram, ntfy) — log intent.
        // Full integration requires NotificationManager wiring (future).
        this.logger.info(
          { channel, recipients, messageLength: message.length, stepId: step.id },
          'Notification step: channel delivery logged (full dispatch requires NotificationManager)'
        );
        return { channel, sent: false, pending: true, message };
      }

      case 'data_validation': {
        const dataPath = String(cfg.dataPath ?? '');
        const onFailure = String(cfg.onFailure ?? 'fail');

        // Resolve the data to validate from context
        let data: unknown;
        if (dataPath) {
          data = readPath(dataPath, ctx);
        } else {
          // Default: validate the previous step's output
          const depIds = step.dependsOn;
          data = depIds.length > 0 ? ctx.steps[depIds[depIds.length - 1]!]?.output : null;
        }

        const schema = cfg.schema as Record<string, unknown> | undefined;
        if (!schema) {
          throw new Error('data_validation: schema is required');
        }

        // Use the existing OutputSchemaValidator
        const validation = _outputSchemaValidator.validate(data, schema);

        if (!validation.valid) {
          if (onFailure === 'fail') {
            throw new Error(`data_validation failed: ${validation.errors?.join('; ')}`);
          }
          // 'warn' or 'skip' — continue with validation result
          this.logger.warn(
            { stepId: step.id, errors: validation.errors },
            'data_validation: validation failed (non-fatal)'
          );
        }

        return { valid: validation.valid, errors: validation.errors ?? [] };
      }

      case 'cache_lookup': {
        const cacheKeyTemplate = String(cfg.cacheKey ?? '');
        const cacheKey = this.resolveTemplate(cacheKeyTemplate, ctx);

        // Check if a previous step with the same cache key produced output.
        // The convention is: steps that want to be cacheable store output at
        // ctx.steps[`cache_${key}`]. This step checks for that entry.
        const cacheStepKey = `cache_${cacheKey}`;
        const cached = ctx.steps[cacheStepKey];
        if (cached?.status === 'completed' && cached.output !== null) {
          return { hit: true, value: cached.output, cacheKey };
        }

        return { hit: false, value: null, cacheKey };
      }

      case 'a2a_delegate':
        // Peers refuse delegated tasks (see POST /api/v1/a2a/receive), so there is nobody to ask
        throw new Error(
          'a2a_delegate: no SecureYeoman server carries out the tasks of another one. ' +
            'Use a webhook step to call a service of your own.'
        );

      default:
        throw new Error(`Unknown step type: ${step.type}`);
    }
  }

  // ── Polling helper ────────────────────────────────────────────

  /**
   * Poll a status function until it returns one of the terminal statuses,
   * or until the deadline is reached.
   */
  private async pollUntilDone(
    getStatus: () => Promise<string>,
    terminalStatuses: string[],
    timeoutMs: number,
    pollIntervalMs: number,
    signal?: AbortSignal
  ): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const status = await getStatus();
      if (terminalStatuses.includes(status)) return status;
      await sleep(pollIntervalMs, signal);
    }
    throw new Error(`Job did not complete within ${timeoutMs}ms timeout`);
  }

  /** A request to the GitHub API: a POST with a body, a GET without. */
  private githubFetch(
    path: string,
    ctx: WorkflowEngineContext,
    body?: Record<string, unknown>
  ): Promise<Response> {
    const { githubToken, githubApiUrl = 'https://api.github.com' } = this.cicdConfig ?? {};
    return fetch(`${githubApiUrl}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body && { 'Content-Type': 'application/json' }),
        ...(githubToken && { Authorization: `Bearer ${githubToken}` }),
      },
      ...(body && { body: JSON.stringify(body) }),
      signal: within(CI_FETCH_TIMEOUT_MS, ctx),
    });
  }

  // ── Agnostic Auth ────────────────────────────────────────────

  private agnosticToken: string | null = null;
  private agnosticTokenPromise: Promise<string | null> | null = null;

  private async getAgnosticHeaders(): Promise<Record<string, string>> {
    if (!this.agnosticConfig) return {};

    if (this.agnosticConfig.apiKey) {
      return { 'X-API-Key': this.agnosticConfig.apiKey };
    }

    // JWT auth via email/password — use promise mutex to avoid concurrent fetches
    if (!this.agnosticToken && this.agnosticConfig.email && this.agnosticConfig.password) {
      if (!this.agnosticTokenPromise) {
        this.agnosticTokenPromise = (async () => {
          const res = await fetch(`${this.agnosticConfig!.url}/api/v1/auth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              username: this.agnosticConfig!.email!,
              password: this.agnosticConfig!.password!,
            }),
            signal: AbortSignal.timeout(10_000),
          });
          if (res.ok) {
            const data = (await res.json()) as { access_token?: string };
            this.agnosticToken = data.access_token ?? null;
          }
          return this.agnosticToken;
        })();
      }
      await this.agnosticTokenPromise;
      this.agnosticTokenPromise = null;
    }

    return this.agnosticToken ? { Authorization: `Bearer ${this.agnosticToken}` } : {};
  }

  /** A number of the config or from a template, 0 if there is none; throws on anything else. */
  private resolveNumber(raw: unknown, label: string, ctx: WorkflowEngineContext): number {
    const n = Number((typeof raw === 'string' ? this.resolveTemplate(raw, ctx) : raw) ?? 0);
    if (isNaN(n)) throw new Error(`${label}: expected number, got '${raw}'`);
    return n;
  }

  // ── Work of other parts of the gateway ───────────────────────

  /** What the step asked for has ended, but not well: then the step has failed too. */
  private assertCompleted(what: string, { status, error }: { status: string; error?: unknown }) {
    if (['failed', 'timeout', 'cancelled'].includes(status)) {
      throw new Error(`${what} ended as ${status}${error ? `: ${errorToString(error)}` : ''}`);
    }
  }

  private async runCode(
    runtime: RuntimeType,
    code: string,
    timeout: number,
    workflowId: string,
    { signal }: WorkflowEngineContext
  ): Promise<ExecutionResult> {
    const manager = this.deps.executionManager;
    if (!manager) {
      throw new Error('Code execution is switched off in the configuration (execution.enabled)');
    }
    try {
      const result = await manager.execute({
        runtime,
        code,
        timeout,
        // Who started a run is not known for each of them, so the approvals are per workflow
        userId: `workflow:${workflowId}`,
        signal,
        oneOff: true,
      });
      signal?.throwIfAborted();
      return result;
    } catch (err) {
      if (!(err instanceof ApprovalRequiredError)) throw err;
      throw new Error(
        `${err.message}. Approve the request ${err.approvalId}, then run the workflow again.`,
        { cause: err }
      );
    }
  }

  /** Under the switches of the operator, and those of the personality that started the workflow. */
  private async callTool(
    cfg: Record<string, unknown>,
    ctx: WorkflowEngineContext
  ): Promise<unknown> {
    const { mcpClient, securityConfig } = this.deps;
    if (!mcpClient) throw new Error('MCP is switched off, so no tool can be called');
    const name = String(cfg.toolName ?? '').trim();
    if (!name) throw new Error('toolName is required');

    const tool = allowedMcpTools(
      mcpClient.getAllTools(),
      {
        ...(await mcpClient.getSwitches()),
        allowNetBoxWrite: securityConfig?.allowNetBoxWrite ?? true,
      },
      actingPersonality.getStore()
    ).get(toModelName(name));
    if (!tool) {
      const forWhom = actingPersonality.getStore() ? ' for the personality' : '';
      throw new Error(`There is no MCP tool "${name}", or it is switched off${forWhom}`);
    }

    // A text that is a single placeholder becomes what it stands for: a list stays a list
    const args = mapTexts(cfg.toolArgs ?? {}, (text) => {
      const path = /^\{\{([^{}]+)\}\}$/.exec(text.trim())?.[1];
      return path ? readPath(path, ctx) : this.resolveTemplate(text, ctx);
    }) as Record<string, unknown>;
    const result = await untilAborted(
      mcpClient.callTool(tool.serverId, tool.name, args),
      ctx.signal
    );
    const text = readMcpResult(result);
    if ((result as { isError?: boolean } | null)?.isError) {
      throw new Error(`The tool "${name}" failed: ${text}`);
    }
    // Read, so that later steps can name its fields
    return parseJson(text) ?? text;
  }

  private async storeResource(
    step: WorkflowStep,
    workflowId: string,
    ctx: WorkflowEngineContext
  ): Promise<unknown> {
    const brain = this.deps.brainManager;
    if (!brain) throw new Error('The brain is switched off, so nothing can be stored');
    const resourceType = String(step.config.resourceType ?? 'memory');
    const template = String(step.config.dataTemplate ?? '');
    // `{ "title": …, "content": … }` or just a text
    const entry = parseJson(template) as { title?: unknown; content?: unknown } | null | undefined;
    const isEntry = typeof entry?.content === 'string';
    const data = this.resolveTemplate(isEntry ? String(entry.content) : template, ctx);
    const title = isEntry && entry.title ? this.resolveTemplate(String(entry.title), ctx) : '';
    if (!data.trim()) throw new Error('There is nothing to store: dataTemplate gives no text');

    const source = `workflow:${workflowId}`;
    const personalityId = actingPersonality.getStore()?.id;
    if (resourceType === 'memory') {
      const memory = title ? `${title}\n\n${data}` : data;
      const { id } = await brain.remember('semantic', memory, source, {}, undefined, personalityId);
      return { resourceType, id, data };
    }
    if (resourceType === 'knowledge') {
      const topic = title || step.name;
      const { id } = await brain.learn(topic, data, source, undefined, personalityId);
      return { resourceType, id, data };
    }
    throw new Error(`Unknown resourceType "${resourceType}". Supported: memory, knowledge`);
  }

  // ── Template Resolution ───────────────────────────────────────

  resolveTemplate(template: string, ctx: WorkflowEngineContext): string {
    return szal.resolveTemplate(template, { steps: ctx.steps, input: ctx.input });
  }

  /** The same for a text that can be JSON: then what is filled in may hold any character. */
  private resolveText(template: string, ctx: WorkflowEngineContext): string {
    const json = parseJson(template);
    if (json === undefined) return this.resolveTemplate(template, ctx);
    return JSON.stringify(mapTexts(json, (text) => this.resolveTemplate(text, ctx)));
  }

  // ── Condition Validation ─────────────────────────────────────

  /**
   * Validate a condition expression at save time (static check — no execution context).
   * Returns { valid: true } or { valid: false, error: <syntax error message> }.
   */
  static validateConditionExpression(expr: string): { valid: boolean; error?: string } {
    return safeValidateCondition(expr);
  }

  /**
   * Validate all condition expressions across workflow steps.
   * Returns an array of errors (empty if all valid).
   */
  static validateWorkflowConditions(
    steps: WorkflowStep[]
  ): { stepId: string; expression: string; error: string }[] {
    const errors: { stepId: string; expression: string; error: string }[] = [];
    for (const step of steps) {
      const condition = (step as Record<string, unknown>).condition as string | undefined;
      if (condition) {
        const result = WorkflowEngine.validateConditionExpression(condition);
        if (!result.valid) {
          errors.push({ stepId: step.id, expression: condition, error: result.error! });
        }
      }
    }
    return errors;
  }

  // ── Condition Evaluation ──────────────────────────────────────

  evaluateCondition(expr: string, ctx: WorkflowEngineContext): boolean {
    try {
      // Try szal's Rust-backed evaluator first (== != && || path resolution)
      // Fall back to safe-eval for expressions with comparison operators (> < >= <=)
      const context = { steps: ctx.steps, input: ctx.input };
      if (/[<>]/.test(expr)) {
        return safeEvalCondition(expr, context);
      }
      return szal.evaluateCondition(expr, context);
    } catch (err) {
      this.logger.warn(
        {
          expression: expr,
          error: errorToString(err),
        },
        'Workflow condition evaluation failed'
      );
      return false;
    }
  }

  // ── Helpers ───────────────────────────────────────────────────

  private buildOutput(ctx: WorkflowEngineContext): Record<string, unknown> {
    const output: Record<string, unknown> = {};
    for (const [id, step] of Object.entries(ctx.steps)) {
      output[id] = step.output;
    }
    return output;
  }
}
