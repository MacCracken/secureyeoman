/**
 * SwarmManager — Orchestrates agent swarms across sequential, parallel, and dynamic strategies.
 *
 * Includes cost-aware scheduling (ADR 085): profiles each role's task type and routes
 * summarisation/classification subtasks to cheaper/faster models while reserving capable
 * models for reasoning-heavy steps.
 */

import type { SecureLogger } from '../logging/logger.js';
import type { SubAgentManager } from './manager.js';
import { SwarmStorage } from './swarm-storage.js';
import { ModelRouter, profileTask } from '../ai/model-router.js';
import type { CostCalculator } from '../ai/cost-calculator.js';
import type {
  SwarmTemplate,
  SwarmTemplateCreate,
  SwarmRun,
  SwarmRunParams,
  SwarmMember,
  DelegationParams,
} from '@secureyeoman/shared';
import { errorToString } from '../utils/errors.js';
import { RunningRuns } from '../utils/running-runs.js';
import { isEligibleForNative, executeViaNative } from './agnosai-bridge.js';
import type { AgentProfile } from '@secureyeoman/shared';

export interface SwarmManagerDeps {
  storage: SwarmStorage;
  subAgentManager: SubAgentManager;
  logger: SecureLogger;
  /** Cost calculator injected for cost-aware swarm scheduling. */
  costCalculator?: CostCalculator;
  /** Per-personality model allowlist forwarded to the model router. */
  allowedModels?: string[];
  /** Active LLM provider name. When 'hoosh', model routing delegates provider selection. */
  activeProvider?: string;
}

export class SwarmManager {
  private readonly storage: SwarmStorage;
  private readonly subAgentManager: SubAgentManager;
  private readonly logger: SecureLogger;
  private readonly modelRouter: ModelRouter | null;
  private readonly allowedModels: string[];
  private readonly activeProvider: string | undefined;
  private readonly runs = new RunningRuns(
    async (runId) => (await this.storage.getRun(runId))?.status === 'cancelled'
  );

  constructor(deps: SwarmManagerDeps) {
    this.storage = deps.storage;
    this.subAgentManager = deps.subAgentManager;
    this.logger = deps.logger;
    this.modelRouter = deps.costCalculator ? new ModelRouter(deps.costCalculator) : null;
    this.allowedModels = deps.allowedModels ?? [];
    this.activeProvider = deps.activeProvider;
  }

  /**
   * Estimate total cost for a proposed swarm run before execution.
   * Returns cost in USD and the per-role model decisions.
   */
  estimateSwarmCost(
    template: SwarmTemplate,
    task: string,
    tokenBudget = 500000,
    context?: string
  ): {
    estimatedCostUsd: number;
    roleDecisions: { role: string; model: string | null; costUsd: number }[];
  } {
    if (!this.modelRouter) {
      return { estimatedCostUsd: 0, roleDecisions: [] };
    }

    const perBudget = Math.floor(tokenBudget / Math.max(template.roles.length, 1));
    const roleDecisions: { role: string; model: string | null; costUsd: number }[] = [];
    let totalCost = 0;

    for (const roleConfig of template.roles) {
      const decision = this.modelRouter.route(task, {
        allowedModels: this.allowedModels,
        tokenBudget: perBudget,
        context,
        activeProvider: this.activeProvider,
      });
      roleDecisions.push({
        role: roleConfig.role,
        model: decision.selectedModel,
        costUsd: decision.estimatedCostUsd,
      });
      totalCost += decision.estimatedCostUsd;
    }

    return { estimatedCostUsd: totalCost, roleDecisions };
  }

  /**
   * Select a model override for a specific swarm role based on task complexity.
   * Returns null when no router is available or no suitable candidate found.
   */
  private selectModelForRole(task: string, tokenBudget: number, context?: string): string | null {
    if (!this.modelRouter) return null;
    const decision = this.modelRouter.route(task, {
      allowedModels: this.allowedModels,
      tokenBudget,
      context,
      activeProvider: this.activeProvider,
    });
    if (decision.selectedModel && decision.confidence >= 0.5) {
      return decision.selectedModel;
    }
    return null;
  }

  /**
   * Append a skills catalog to the context string for a given profile.
   * Skills are loaded from agents.profile_skills and injected as a concise
   * "Available skills" section, matching the SoulManager pattern (Phase 89).
   */
  private async buildContextWithProfileSkills(
    profileName: string,
    context: string
  ): Promise<string> {
    try {
      // Look up profile by name to get its id
      const profile = await this.subAgentManager.getProfileByName(profileName);
      if (!profile) return context;

      const skills = await this.storage.getProfileSkills(profile.id);
      if (skills.length === 0) return context;

      const skillCatalog = skills
        .map((s) => `- **${s.name}**: ${s.description || s.instructions.slice(0, 120)}`)
        .join('\n');
      const skillSection = `\n\n[Available skills for this agent]\n${skillCatalog}`;
      return context ? `${context}${skillSection}` : skillSection;
    } catch {
      // Non-fatal — proceed without skill injection
      return context;
    }
  }

  async initialize(): Promise<void> {
    await this.storage.seedBuiltinTemplates();
    this.logger.debug('SwarmManager initialized with built-in templates');
  }

  // ── Templates ─────────────────────────────────────────────────

  async listTemplates(opts?: {
    limit?: number;
    offset?: number;
  }): Promise<{ templates: SwarmTemplate[]; total: number }> {
    return this.storage.listTemplates(opts);
  }

  async getTemplate(id: string): Promise<SwarmTemplate | null> {
    return this.storage.getTemplate(id);
  }

  async createTemplate(data: SwarmTemplateCreate): Promise<SwarmTemplate> {
    return this.storage.createTemplate(data);
  }

  async updateTemplate(
    id: string,
    data: Partial<SwarmTemplateCreate>
  ): Promise<SwarmTemplate | null> {
    const existing = await this.storage.getTemplate(id);
    if (!existing) return null;
    if (existing.isBuiltin) throw new Error('Cannot edit built-in templates');
    return this.storage.updateTemplate(id, data);
  }

  async deleteTemplate(id: string): Promise<boolean> {
    return this.storage.deleteTemplate(id);
  }

  // ── Runs ──────────────────────────────────────────────────────

  async getSwarmRun(id: string): Promise<SwarmRun | null> {
    const run = await this.storage.getRun(id);
    if (!run) return null;
    const members = await this.storage.getMembersForRun(id);
    return { ...run, members };
  }

  async listSwarmRuns(filter?: {
    status?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ runs: SwarmRun[]; total: number }> {
    return this.storage.listRuns(filter);
  }

  async cancelSwarm(id: string): Promise<void> {
    const run = await this.storage.getRun(id);
    if (!run) throw new Error(`Swarm run not found: ${id}`);
    if (run.status !== 'pending' && run.status !== 'running') {
      throw new Error(`Cannot cancel swarm in status: ${run.status}`);
    }
    await this.storage.updateRun(id, { status: 'cancelled', completedAt: Date.now() });
    this.runs.cancel(id);
  }

  // ── Execution ─────────────────────────────────────────────────

  /** @param partOf The signal of the workflow run that this swarm is a step of. */
  async executeSwarm(params: SwarmRunParams, partOf?: AbortSignal): Promise<SwarmRun> {
    const template = await this.storage.getTemplate(params.templateId);
    if (!template) {
      throw new Error(`Swarm template not found: ${params.templateId}`);
    }

    const run = await this.storage.createRun(params, template);

    await this.runs.supervise(run.id, partOf, (signal) =>
      this.executeRun(run, template, params, signal)
    );
    return (await this.getSwarmRun(run.id))!;
  }

  private async executeRun(
    run: SwarmRun,
    template: SwarmTemplate,
    params: SwarmRunParams,
    signal: AbortSignal
  ): Promise<void> {
    await this.storage.updateRun(run.id, { status: 'running', startedAt: Date.now() });

    try {
      let result: string;

      // Try native agnosai orchestration for sequential/parallel (2000-4500x faster)
      const profiles = await this.resolveProfiles(template);
      if (profiles && isEligibleForNative(template, profiles)) {
        const nativeResult = await executeViaNative(template, params, profiles);
        if (nativeResult) {
          this.logger.debug(
            { runId: run.id, strategy: template.strategy },
            'Swarm executed via native agnosai'
          );
          result = nativeResult.result ?? '';

          // Persist members from native result
          if (nativeResult.members) {
            for (const member of nativeResult.members) {
              await this.storage.createMember({
                swarmRunId: run.id,
                role: member.role,
                profileName: member.profileName,
                seqOrder: member.seqOrder,
              });
            }
          }

          const totals = await this.collectTokenTotals(run.id);
          await this.storage.updateRun(run.id, {
            status: 'completed',
            result,
            completedAt: Date.now(),
            tokensUsedPrompt: totals.prompt,
            tokensUsedCompletion: totals.completion,
          });
          return;
        }
      }

      // Fallback: TS orchestration
      switch (template.strategy) {
        case 'sequential':
          result = await this.runSequential(run, template, params, signal);
          break;
        case 'parallel':
          result = await this.runParallel(run, template, params, signal);
          break;
        case 'dynamic':
          result = await this.runDynamic(run, template, params, signal);
          break;
        default:
          throw new Error(`Unknown swarm strategy: ${String(template.strategy)}`);
      }

      const totals = await this.collectTokenTotals(run.id);
      await this.storage.updateRun(run.id, {
        status: 'completed',
        result,
        completedAt: Date.now(),
        tokensUsedPrompt: totals.prompt,
        tokensUsedCompletion: totals.completion,
      });
    } catch (err) {
      if (signal.aborted) {
        // The database says so already, unless it is the workflow that was cancelled
        await this.storage.updateRun(run.id, { status: 'cancelled', completedAt: Date.now() });
        this.logger.info({ runId: run.id }, 'Swarm run cancelled');
        return;
      }
      const msg = errorToString(err);
      this.logger.error({ runId: run.id, error: msg }, 'Swarm execution failed');
      await this.storage.updateRun(run.id, {
        status: 'failed',
        error: msg,
        completedAt: Date.now(),
      });
    }
  }

  /** The answer of one member, which is recorded; throws when it has none. */
  private async runMember(
    member: SwarmMember,
    params: DelegationParams,
    signal: AbortSignal
  ): Promise<string> {
    await this.storage.updateMember(member.id, { status: 'running', startedAt: Date.now() });

    let delegationId: string | undefined;
    try {
      const delegation = await this.subAgentManager.delegate(params, { signal });
      delegationId = delegation.delegationId;
      if (delegation.status !== 'completed') {
        throw new Error(delegation.error ?? `The delegation ended as ${delegation.status}`);
      }
      const result = delegation.result ?? '';
      await this.storage.updateMember(member.id, {
        status: 'completed',
        result,
        delegationId,
        completedAt: Date.now(),
      });
      return result;
    } catch (err) {
      await this.storage.updateMember(member.id, {
        status: signal.aborted ? 'cancelled' : 'failed',
        result: `Error: ${errorToString(err)}`,
        delegationId,
        completedAt: Date.now(),
      });
      signal.throwIfAborted();
      throw err;
    }
  }

  // ── Sequential ────────────────────────────────────────────────

  private async runSequential(
    run: SwarmRun,
    template: SwarmTemplate,
    params: SwarmRunParams,
    signal: AbortSignal
  ): Promise<string> {
    const completedMembers: SwarmMember[] = [];
    let lastResult: string | null = null;

    for (let i = 0; i < template.roles.length; i++) {
      const roleConfig = template.roles[i]!;

      const member = await this.storage.createMember({
        swarmRunId: run.id,
        role: roleConfig.role,
        profileName: roleConfig.profileName,
        seqOrder: i,
      });

      // Build context: original task + prior member results
      let context = params.context ?? '';
      if (completedMembers.length > 0) {
        const priorResults = completedMembers
          .map((m) => `[${m.role} result]:\n${m.result ?? ''}`)
          .join('\n\n');
        context = context ? `${context}\n\n${priorResults}` : priorResults;
      }

      const perBudget = Math.floor((params.tokenBudget ?? 500000) / template.roles.length);
      const roleTaskProfile = profileTask(params.task, context || undefined);
      const modelOverride = this.selectModelForRole(params.task, perBudget, context || undefined);
      if (modelOverride) {
        this.logger.debug(
          {
            runId: run.id,
            role: roleConfig.role,
            model: modelOverride,
            taskType: roleTaskProfile.taskType,
            complexity: roleTaskProfile.complexity,
          },
          'Cost-aware swarm: selected model for role'
        );
      }

      // Inject profile skills into context (Phase 89)
      const enrichedContext = await this.buildContextWithProfileSkills(
        roleConfig.profileName,
        context
      );

      try {
        lastResult = await this.runMember(
          member,
          {
            profile: roleConfig.profileName,
            task: params.task,
            context: enrichedContext || undefined,
            maxTokenBudget: perBudget,
            modelOverride: modelOverride ?? undefined,
          },
          signal
        );
      } catch (err) {
        // The ones after it would work on nothing
        throw new Error(`${roleConfig.role}: ${errorToString(err)}`, { cause: err });
      }
      completedMembers.push({ ...member, result: lastResult });
    }

    return lastResult ?? '';
  }

  // ── Parallel ──────────────────────────────────────────────────

  private async runParallel(
    run: SwarmRun,
    template: SwarmTemplate,
    params: SwarmRunParams,
    signal: AbortSignal
  ): Promise<string> {
    // Create all member rows
    const members = await Promise.all(
      template.roles.map((roleConfig, i) =>
        this.storage.createMember({
          swarmRunId: run.id,
          role: roleConfig.role,
          profileName: roleConfig.profileName,
          seqOrder: i,
        })
      )
    );

    // Execute all roles in parallel
    const perBudget = Math.floor(
      (params.tokenBudget ?? 500000) /
        (template.roles.length + (template.coordinatorProfile ? 1 : 0))
    );

    const answers = await Promise.allSettled(
      members.map((member, i) => {
        const modelOverride = this.selectModelForRole(params.task, perBudget, params.context);
        return this.runMember(
          member,
          {
            profile: template.roles[i]!.profileName,
            task: params.task,
            context: params.context || undefined,
            maxTokenBudget: perBudget,
            modelOverride: modelOverride ?? undefined,
          },
          signal
        );
      })
    );
    signal.throwIfAborted();
    const errors = answers.flatMap((a) =>
      a.status === 'rejected' ? [errorToString(a.reason)] : []
    );
    if (errors.length > 0 && errors.length === answers.length) {
      throw new Error(`every member failed: ${errors.join('; ')}`);
    }
    // One that failed is noted in what the others made
    const results = answers.map((answer, i) => ({
      role: template.roles[i]!.role,
      result:
        answer.status === 'fulfilled' ? answer.value : `Error: ${errorToString(answer.reason)}`,
    }));

    // If coordinator profile is set, synthesize results
    if (template.coordinatorProfile) {
      const synthContext = results.map((r) => `[${r.role} result]:\n${r.result}`).join('\n\n');

      const coordMember = await this.storage.createMember({
        swarmRunId: run.id,
        role: 'coordinator',
        profileName: template.coordinatorProfile,
        seqOrder: members.length,
      });

      try {
        return await this.runMember(
          coordMember,
          {
            profile: template.coordinatorProfile,
            task: params.task,
            context: synthContext,
            maxTokenBudget: perBudget,
          },
          signal
        );
      } catch {
        // Without its synthesis the work of the members is still there
        signal.throwIfAborted();
      }
    }

    // Without coordinator, combine all results
    return results.map((r) => `[${r.role}]:\n${r.result}`).join('\n\n');
  }

  // ── Dynamic ───────────────────────────────────────────────────

  private async runDynamic(
    run: SwarmRun,
    template: SwarmTemplate,
    params: SwarmRunParams,
    signal: AbortSignal
  ): Promise<string> {
    const coordinatorProfile = template.coordinatorProfile ?? 'researcher';

    const member = await this.storage.createMember({
      swarmRunId: run.id,
      role: 'coordinator',
      profileName: coordinatorProfile,
      seqOrder: 0,
    });

    return this.runMember(
      member,
      {
        profile: coordinatorProfile,
        task: params.task,
        context: params.context || undefined,
        maxTokenBudget: params.tokenBudget ?? 500000,
      },
      signal
    );
  }

  // ── Helpers ───────────────────────────────────────────────────

  /**
   * Resolve all profiles referenced by a template's roles.
   * Returns null if any profile is missing (native path requires all profiles).
   */
  private async resolveProfiles(
    template: SwarmTemplate
  ): Promise<Map<string, AgentProfile> | null> {
    try {
      const profiles = new Map<string, AgentProfile>();
      for (const role of template.roles) {
        const profile = await this.subAgentManager.getProfileByName(role.profileName);
        if (!profile) return null;
        profiles.set(role.profileName, profile);
      }
      return profiles;
    } catch {
      return null;
    }
  }

  private async collectTokenTotals(
    _runId: string
  ): Promise<{ prompt: number; completion: number }> {
    // Token totals are tracked per delegation; for now we keep it simple
    // and return zero (delegations track their own usage separately).
    return { prompt: 0, completion: 0 };
  }
}
