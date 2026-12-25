/**
 * SubAgentManager — Execution engine for sub-agent delegation.
 *
 * Spawns subordinate agents with specialized personas, manages their
 * lifecycle (token budgets, timeouts, depth limits), and collects results.
 */

import { AIClient, type AIClientConfig, type AIClientDeps } from '../ai/client.js';
import type { McpClientManager } from '../mcp/client.js';
import type { AuditChain } from '../logging/audit-chain.js';
import type { SecureLogger } from '../logging/logger.js';
import type { BrainManager } from '../brain/manager.js';
import type { ExtensionManager } from '../extensions/manager.js';
import { uuidv7 } from '../utils/crypto.js';
import { errorToString } from '../utils/errors.js';
import { RunCancelledError } from '../utils/running-runs.js';
import { untilAborted } from '../utils/sleep.js';
import { spawn } from 'node:child_process';
import { SubAgentStorage, type DelegationRecord } from './storage.js';
import { getDelegationTools } from './tools.js';
import { ModelRouter } from '../ai/model-router.js';
import { runMcpTool } from '../ai/chat-tools.js';
import { isMalformedCall, MALFORMED_CALL } from '../ai/providers/oai-compat.js';
import {
  actingPersonality,
  allowedMcpTools,
  fitTools,
  selectForContext,
} from '../ai/mcp-tool-selection.js';
import type { CostCalculator } from '../ai/cost-calculator.js';
import type {
  AgentProfile,
  AgentProfileCreate,
  AgentProfileUpdate,
  DelegationConfig,
  DelegationParams,
  DelegationResult,
  SubAgentInfo,
  SecurityConfig,
  AIMessage,
  McpToolDef,
} from '@secureyeoman/shared';

/**
 * Check whether a tool name is permitted by a profile's allowedTools list.
 *
 * Pattern rules (evaluated in order):
 *   []          — empty list means all tools are allowed (backwards-compatible default)
 *   '*'         — wildcard: allow everything
 *                 (of both, a request offers only those that the task is about)
 *   'prefix_*'  — allow any tool whose name starts with 'prefix_'
 *   'exact'     — exact name match
 *
 * Examples:
 *   ['web_*', 'memory_recall']  → all web_ tools + memory_recall
 *   ['fs_*', 'git_*']           → filesystem + git tools only
 *   []                          → all tools (no restriction)
 */
function toolMatchesProfile(toolName: string, allowedTools: string[]): boolean {
  if (allowedTools.length === 0) return true;
  return allowedTools.some((pattern) => {
    if (pattern === '*') return true;
    if (pattern.endsWith('_*')) return toolName.startsWith(pattern.slice(0, -1));
    return toolName === pattern;
  });
}

export interface SubAgentManagerDeps {
  storage: SubAgentStorage;
  aiClientConfig: AIClientConfig;
  aiClientDeps: AIClientDeps;
  mcpClient?: McpClientManager;
  auditChain: AuditChain;
  logger: SecureLogger;
  brainManager?: BrainManager;
  /** Top-level security config; used to enforce allowSubAgents kill-switch */
  securityConfig?: SecurityConfig;
  /** Optional extension manager for lifecycle hook emissions */
  extensionManager?: ExtensionManager;
  /** Cost calculator injected for intelligent model routing. */
  costCalculator?: CostCalculator;
  /** Active LLM provider name. When 'hoosh', model routing delegates provider selection. */
  activeProvider?: string;
}

interface ActiveDelegation {
  abortController: AbortController;
  promise: Promise<DelegationResult>;
  startedAt: number;
  profileName: string;
  task: string;
  depth: number;
  tokenBudget: number;
  tokensUsed: number;
  initiatedByPersonalityId?: string;
}

export class SubAgentManager {
  private readonly storage: SubAgentStorage;
  private readonly config: DelegationConfig;
  private readonly deps: SubAgentManagerDeps;
  private readonly activeDelegations = new Map<string, ActiveDelegation>();
  private readonly modelRouter: ModelRouter | null;

  constructor(config: DelegationConfig, deps: SubAgentManagerDeps) {
    this.config = config;
    this.deps = deps;
    this.storage = deps.storage;
    this.modelRouter = deps.costCalculator ? new ModelRouter(deps.costCalculator) : null;
  }

  async initialize(): Promise<void> {
    await this.storage.seedBuiltinProfiles();
    // Load persisted delegation.enabled state (set via the dashboard toggle)
    const storedEnabled = await this.storage.getStoredEnabled();
    if (storedEnabled !== null) {
      this.config.enabled = storedEnabled;
    }
    // Prune completed delegations older than 90 days on startup
    const pruned = await this.storage.pruneDelegations(90);
    if (pruned > 0) {
      this.deps.logger.info(`Pruned ${pruned} old delegation records`);
    }
    this.deps.logger.debug('SubAgentManager initialized with built-in profiles');
  }

  // ── Delegation ──────────────────────────────────────────────────

  async delegate(
    params: DelegationParams,
    parentContext?: {
      delegationId?: string;
      depth?: number;
      remainingBudget?: number;
      /** Ends the work with that of whoever asked for it. */
      signal?: AbortSignal;
    }
  ): Promise<DelegationResult> {
    parentContext?.signal?.throwIfAborted();
    // Top-level security kill-switch — the single system-level gate.
    // SecurityConfig.allowSubAgents is the authoritative enable/disable for the feature;
    // the internal config.enabled flag is superseded by the security policy.
    if (this.deps.securityConfig && !this.deps.securityConfig.allowSubAgents) {
      throw new Error('Sub-agent delegation is disabled by security policy');
    }

    // If no securityConfig is present (e.g. tests), fall back to config.enabled
    if (!this.deps.securityConfig && !this.config.enabled) {
      throw new Error('Sub-agent delegation is not enabled');
    }

    const depth = parentContext?.depth ?? 0;
    const maxDepth = params.maxDepth ?? this.config.maxDepth;

    if (depth >= maxDepth) {
      throw new Error(`Maximum delegation depth (${maxDepth}) reached`);
    }

    if (this.activeDelegations.size >= this.config.maxConcurrent) {
      throw new Error(`Maximum concurrent delegations (${this.config.maxConcurrent}) reached`);
    }

    // Resolve profile
    let profile = await this.storage.getProfile(params.profile);
    if (!profile) {
      profile = await this.storage.getProfileByName(params.profile);
    }
    if (!profile) {
      throw new Error(`Agent profile not found: ${params.profile}`);
    }

    // Compute token budget — clamp between a 20k minimum (prevents AI-specified
    // values that are too low to complete any real task) and the configured max.
    const MIN_TOKEN_BUDGET = 20_000;
    const tokenBudget = Math.max(
      MIN_TOKEN_BUDGET,
      Math.min(
        params.maxTokenBudget ?? this.config.tokenBudget.default,
        profile.maxTokenBudget,
        this.config.tokenBudget.max,
        parentContext?.remainingBudget ?? this.config.tokenBudget.max
      )
    );

    const timeoutMs = params.timeout ?? this.config.defaultTimeout;
    const delegationId = uuidv7();

    // Create delegation record
    await this.storage.createDelegation({
      id: delegationId,
      parentDelegationId: parentContext?.delegationId,
      profileId: profile.id,
      task: params.task,
      context: params.context,
      status: 'pending',
      depth,
      maxDepth,
      tokenBudget,
      timeoutMs,
      initiatedBy: parentContext?.delegationId ? 'sub-agent' : 'user',
      correlationId: parentContext?.delegationId,
    });

    // Create abort controller and start execution
    const abortController = new AbortController();
    const signal = parentContext?.signal
      ? AbortSignal.any([abortController.signal, parentContext.signal])
      : abortController.signal;
    const promise = this.executeDelegation(
      delegationId,
      profile,
      params,
      depth,
      maxDepth,
      tokenBudget,
      timeoutMs,
      signal,
      parentContext?.delegationId
    );

    const startedAt = Date.now();
    this.activeDelegations.set(delegationId, {
      abortController,
      promise,
      startedAt,
      profileName: profile.name,
      task: params.task,
      depth,
      tokenBudget,
      tokensUsed: 0,
      initiatedByPersonalityId: params.initiatedByPersonalityId,
    });

    // Hard timeout: if the soft abort (inside executeDelegation) doesn't resolve
    // the promise within a grace period, force cleanup so activeDelegations
    // doesn't permanently block new delegations.
    const HARD_TIMEOUT_GRACE_MS = 10_000;
    const hardTimeoutMs = timeoutMs + HARD_TIMEOUT_GRACE_MS;
    let hardTimeoutHandle: ReturnType<typeof setTimeout> | undefined;

    try {
      const result = await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          hardTimeoutHandle = setTimeout(() => {
            abortController.abort(new DelegationTimeoutError(timeoutMs));
            reject(new Error(`Delegation hard timeout after ${hardTimeoutMs}ms`));
          }, hardTimeoutMs);
          hardTimeoutHandle.unref();
        }),
      ]);
      return result;
    } catch (err) {
      // Hard timeout triggered — return a timeout result instead of throwing,
      // so the caller gets a structured response like a normal timeout.
      const errorMsg = err instanceof Error ? err.message : 'Hard timeout';
      await this.storage
        .updateDelegation(delegationId, {
          status: 'timeout',
          error: errorMsg,
          completedAt: Date.now(),
        })
        .catch(() => {
          /* best-effort — may already be updated by executeDelegation */
        });

      return {
        delegationId,
        profile: profile.name,
        status: 'timeout',
        result: null,
        error: errorMsg,
        tokenUsage: { prompt: 0, completion: 0, total: 0 },
        durationMs: Date.now() - startedAt,
        subDelegations: [],
      };
    } finally {
      if (hardTimeoutHandle) clearTimeout(hardTimeoutHandle);
      this.activeDelegations.delete(delegationId);
    }
  }

  async listActive(): Promise<SubAgentInfo[]> {
    const infos: SubAgentInfo[] = [];
    for (const [delegationId, active] of this.activeDelegations) {
      infos.push({
        delegationId,
        profileId: '',
        profileName: active.profileName,
        task: active.task,
        status: 'running',
        depth: active.depth,
        tokensUsed: active.tokensUsed,
        tokenBudget: active.tokenBudget,
        startedAt: active.startedAt,
        elapsedMs: Date.now() - active.startedAt,
        initiatedByPersonalityId: active.initiatedByPersonalityId,
      });
    }
    return infos;
  }

  async cancel(delegationId: string): Promise<void> {
    const active = this.activeDelegations.get(delegationId);
    if (active) {
      active.abortController.abort(new RunCancelledError());
      await this.storage.updateDelegation(delegationId, {
        status: 'cancelled',
        completedAt: Date.now(),
      });
    }
  }

  async getResult(delegationId: string): Promise<DelegationResult | null> {
    const record = await this.storage.getDelegation(delegationId);
    if (!record) return null;
    return this.buildResultFromRecord(record);
  }

  // ── Profile CRUD passthrough ────────────────────────────────────

  async getProfile(id: string): Promise<AgentProfile | null> {
    return this.storage.getProfile(id);
  }

  async getProfileByName(name: string): Promise<AgentProfile | null> {
    return this.storage.getProfileByName(name);
  }

  async listProfiles(opts?: {
    limit?: number;
    offset?: number;
  }): Promise<{ profiles: AgentProfile[]; total: number }> {
    return this.storage.listProfiles(opts);
  }

  async createProfile(data: AgentProfileCreate): Promise<AgentProfile> {
    return this.storage.createProfile(data);
  }

  async updateProfile(id: string, data: AgentProfileUpdate): Promise<AgentProfile | null> {
    return this.storage.updateProfile(id, data);
  }

  async deleteProfile(id: string): Promise<boolean> {
    return this.storage.deleteProfile(id);
  }

  // ── Delegation queries ──────────────────────────────────────────

  async getDelegation(id: string): Promise<DelegationRecord | null> {
    return this.storage.getDelegation(id);
  }

  async listDelegations(filter?: {
    status?: string;
    profileId?: string;
    limit?: number;
    offset?: number;
  }) {
    return this.storage.listDelegations(
      filter as Parameters<SubAgentStorage['listDelegations']>[0]
    );
  }

  async getActiveDelegations() {
    return this.storage.getActiveDelegations();
  }

  async getDelegationTree(rootId: string) {
    return this.storage.getDelegationTree(rootId);
  }

  async getDelegationMessages(delegationId: string) {
    return this.storage.getDelegationMessages(delegationId);
  }

  getConfig(): DelegationConfig {
    return this.config;
  }

  /** Toggle delegation.enabled and persist to DB. */
  async setEnabled(enabled: boolean): Promise<void> {
    this.config.enabled = enabled;
    await this.storage.storeEnabled(enabled);
  }

  /** Whether sub-agents are allowed by top-level security policy */
  isAllowedBySecurityPolicy(): boolean {
    return this.deps.securityConfig?.allowSubAgents !== false;
  }

  /**
   * The MCP tools that match the patterns and are switched on: by the operator, and for
   * the personality that delegates. By the name that the model gets.
   */
  private async usableMcpTools(patterns: string[]): Promise<Map<string, McpToolDef>> {
    const { mcpClient, securityConfig } = this.deps;
    if (!mcpClient) return new Map();
    return allowedMcpTools(
      mcpClient.getAllTools().filter((t) => toolMatchesProfile(t.name, patterns)),
      {
        ...(await mcpClient.getSwitches()),
        allowNetBoxWrite: securityConfig?.allowNetBoxWrite ?? true,
      },
      actingPersonality.getStore()
    );
  }

  // ── Execution engine ────────────────────────────────────────────

  private async executeDelegation(
    delegationId: string,
    profile: AgentProfile,
    params: DelegationParams,
    depth: number,
    maxDepth: number,
    tokenBudget: number,
    timeoutMs: number,
    signal: AbortSignal,
    _parentDelegationId?: string
  ): Promise<DelegationResult> {
    const startTime = Date.now();
    let tokensUsedPrompt = 0;
    let tokensUsedCompletion = 0;

    // Update status to running
    await this.storage.updateDelegation(delegationId, {
      status: 'running',
      startedAt: startTime,
    });

    // Set up timeout
    const timeoutId = setTimeout(() => {
      const active = this.activeDelegations.get(delegationId);
      if (active) {
        active.abortController.abort(new DelegationTimeoutError(timeoutMs));
      }
    }, timeoutMs);

    try {
      // Type dispatch: binary and mcp-bridge are zero-cost; llm is the default agentic loop
      const profileType = (profile as any).type ?? 'llm';
      if (profileType === 'binary') {
        return await this.executeBinaryDelegation(
          delegationId,
          profile,
          params,
          startTime,
          timeoutMs,
          signal
        );
      }
      if (profileType === 'mcp-bridge') {
        return await this.executeMcpBridgeDelegation(
          delegationId,
          profile,
          params,
          startTime,
          timeoutMs,
          signal
        );
      }

      // Resolve model: explicit override > intelligent router > profile default > system default
      let resolvedModel: string | undefined;

      if (params.modelOverride) {
        // Swarm scheduler or caller already selected a model
        resolvedModel = params.modelOverride;
      } else if (this.modelRouter) {
        const routingDecision = this.modelRouter.route(params.task, {
          defaultModel: profile.defaultModel ?? undefined,
          tokenBudget,
          context: params.context,
          activeProvider: this.deps.activeProvider,
        });

        if (routingDecision.selectedModel && routingDecision.confidence >= 0.5) {
          resolvedModel = routingDecision.selectedModel;
          this.deps.logger.debug(
            {
              delegationId,
              selectedModel: routingDecision.selectedModel,
              tier: routingDecision.tier,
              confidence: routingDecision.confidence,
              taskType: routingDecision.taskProfile.taskType,
              complexity: routingDecision.taskProfile.complexity,
            },
            'ModelRouter selected model for delegation'
          );
        } else {
          resolvedModel = profile.defaultModel ?? undefined;
        }
      } else {
        resolvedModel = profile.defaultModel ?? undefined;
      }

      // Create fresh AIClient with resolved model
      const aiConfig: AIClientConfig = {
        ...this.deps.aiClientConfig,
        model: {
          ...this.deps.aiClientConfig.model,
          ...(resolvedModel ? { model: resolvedModel } : {}),
        },
      };
      const aiClient = new AIClient(aiConfig, this.deps.aiClientDeps);

      // Build tools: delegation tools (depth-filtered) + MCP tools
      // A swarm is started by a personality; nothing here could run one
      const delegationTools = getDelegationTools(depth, maxDepth).filter(
        ({ name }) => name !== 'create_swarm'
      );
      // Fix: wire MCP tools to the LLM sub-agent (ADR 069)
      const mcpTools = await this.usableMcpTools(profile.allowedTools);
      const context = {
        message: params.context ? `${params.task}\n${params.context}` : params.task,
        personalityPrompt: profile.systemPrompt,
      };
      // A profile that names its tools gets their schemas, one that names none only those
      // that the task is about: all of them together fill the budget before the work begins
      const namesItsTools = profile.allowedTools.length > 0 && !profile.allowedTools.includes('*');
      const { schemasToSend } = selectForContext(mcpTools, namesItsTools, context);
      const tools = fitTools(
        [...delegationTools, ...schemasToSend],
        aiClient.getToolLimit(),
        context,
        (name) => !mcpTools.has(name),
        this.deps.logger
      );

      // Compose messages
      const messages: AIMessage[] = [
        { role: 'system', content: profile.systemPrompt },
        {
          role: 'user',
          content: params.context
            ? `Context:\n${params.context}\n\nTask:\n${params.task}`
            : params.task,
        },
      ];

      const subDelegations: DelegationResult[] = [];

      // Agentic loop
      while (tokensUsedPrompt + tokensUsedCompletion < tokenBudget) {
        const response = await untilAborted(
          aiClient.chat({
            messages,
            tools: tools.length > 0 ? tools : undefined,
            stream: false,
          }),
          signal
        );

        // Track token usage
        tokensUsedPrompt += response.usage.inputTokens;
        tokensUsedCompletion += response.usage.outputTokens;

        // Update active tracking
        const active = this.activeDelegations.get(delegationId);
        if (active) {
          active.tokensUsed = tokensUsedPrompt + tokensUsedCompletion;
        }

        if (response.stopReason === 'end_turn' || !response.toolCalls?.length) {
          // Done — extract result
          const result = response.content;

          // Seal conversation
          if (this.config.context.sealOnComplete) {
            for (const msg of messages) {
              await this.storage.storeDelegationMessage({
                delegationId,
                role: msg.role,
                content: msg.content,
                toolCalls: msg.toolCalls,
                toolResult: msg.toolResult,
              });
            }
            // Store final assistant message
            await this.storage.storeDelegationMessage({
              delegationId,
              role: 'assistant',
              content: result,
              tokenCount: response.usage.outputTokens,
            });
          }

          await this.storage.updateDelegation(delegationId, {
            status: 'completed',
            result,
            tokensUsedPrompt,
            tokensUsedCompletion,
            completedAt: Date.now(),
          });

          await this.auditRecord('delegation_completed', {
            delegationId,
            profile: profile.name,
            depth,
            tokensUsed: tokensUsedPrompt + tokensUsedCompletion,
            durationMs: Date.now() - startTime,
          });

          return {
            delegationId,
            profile: profile.name,
            status: 'completed',
            result,
            error: null,
            tokenUsage: {
              prompt: tokensUsedPrompt,
              completion: tokensUsedCompletion,
              total: tokensUsedPrompt + tokensUsedCompletion,
            },
            durationMs: Date.now() - startTime,
            subDelegations,
          };
        }

        // Process tool calls
        if (response.toolCalls?.length) {
          // Add assistant message with tool calls
          messages.push({
            role: 'assistant',
            content: response.content || '',
            toolCalls: response.toolCalls,
            // Without them Anthropic refuses the next request of a model that thinks
            thinkingBlocks: response.thinkingBlocks,
          });

          for (const toolCall of response.toolCalls) {
            signal.throwIfAborted();
            let toolContent: string;
            let isError = false;

            try {
              if (isMalformedCall(toolCall)) {
                toolContent = JSON.stringify({ error: MALFORMED_CALL });
                isError = true;
              } else if (toolCall.name === 'delegate_task') {
                const subResult = await this.delegate(
                  {
                    profile: toolCall.arguments.profile as string,
                    task: toolCall.arguments.task as string,
                    context: toolCall.arguments.context as string | undefined,
                    maxTokenBudget: toolCall.arguments.maxTokenBudget as number | undefined,
                  },
                  {
                    delegationId,
                    depth: depth + 1,
                    remainingBudget: tokenBudget - (tokensUsedPrompt + tokensUsedCompletion),
                    signal,
                  }
                );
                subDelegations.push(subResult);
                isError = subResult.status !== 'completed';
                toolContent = JSON.stringify({
                  status: subResult.status,
                  result: subResult.result,
                  ...(subResult.error ? { error: subResult.error } : {}),
                  tokenUsage: subResult.tokenUsage,
                  durationMs: subResult.durationMs,
                });
              } else if (toolCall.name === 'list_sub_agents') {
                const active = await this.listActive();
                toolContent = JSON.stringify(active);
              } else if (toolCall.name === 'get_delegation_result') {
                const result = await this.getResult(toolCall.arguments.delegationId as string);
                toolContent = result
                  ? JSON.stringify(result)
                  : JSON.stringify({ error: 'Delegation not found' });
              } else if (mcpTools.has(toolCall.name)) {
                ({ content: toolContent, isError } = await untilAborted(
                  runMcpTool(
                    this.deps.mcpClient!,
                    mcpTools.get(toolCall.name)!,
                    toolCall.arguments
                  ),
                  signal
                ));
              } else {
                // Unknown tool — return error
                toolContent = JSON.stringify({ error: `Unknown tool: ${toolCall.name}` });
                isError = true;
              }
            } catch (err) {
              toolContent = JSON.stringify({
                error: err instanceof Error ? err.message : 'Tool execution failed',
              });
              isError = true;
            }

            messages.push({
              role: 'tool',
              content: toolContent,
              toolResult: {
                toolCallId: toolCall.id,
                content: toolContent,
                isError,
              },
            });
          }
        }
      }

      // Budget exhausted
      await this.storage.updateDelegation(delegationId, {
        status: 'failed',
        error: 'Token budget exhausted',
        tokensUsedPrompt,
        tokensUsedCompletion,
        completedAt: Date.now(),
      });

      return {
        delegationId,
        profile: profile.name,
        status: 'failed',
        result: null,
        error: 'Token budget exhausted',
        tokenUsage: {
          prompt: tokensUsedPrompt,
          completion: tokensUsedCompletion,
          total: tokensUsedPrompt + tokensUsedCompletion,
        },
        durationMs: Date.now() - startTime,
        subDelegations,
      };
    } catch (err) {
      const status = !signal.aborted
        ? 'failed'
        : signal.reason instanceof DelegationTimeoutError
          ? 'timeout'
          : 'cancelled';
      const errorMsg = errorToString(signal.aborted ? signal.reason : err);

      await this.storage.updateDelegation(delegationId, {
        status: status,
        error: errorMsg,
        tokensUsedPrompt,
        tokensUsedCompletion,
        completedAt: Date.now(),
      });

      await this.auditRecord('delegation_failed', {
        delegationId,
        profile: profile.name,
        depth,
        status,
        error: errorMsg,
      });

      return {
        delegationId,
        profile: profile.name,
        status: status,
        result: null,
        error: errorMsg,
        tokenUsage: {
          prompt: tokensUsedPrompt,
          completion: tokensUsedCompletion,
          total: tokensUsedPrompt + tokensUsedCompletion,
        },
        durationMs: Date.now() - startTime,
        subDelegations: [],
      };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Execute a 'binary' profile: spawn the configured executable, write a JSON
   * payload to stdin, parse stdout as { result: string, cost?: number }.
   * Zero LLM token cost.
   */
  private async executeBinaryDelegation(
    delegationId: string,
    profile: AgentProfile,
    params: DelegationParams,
    startTime: number,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<DelegationResult> {
    if (!this.deps.securityConfig?.allowBinaryAgents) {
      const err = 'Binary sub-agents are disabled by security policy (allowBinaryAgents: false)';
      await this.storage.updateDelegation(delegationId, {
        status: 'failed',
        error: err,
        completedAt: Date.now(),
        tokensUsedPrompt: 0,
        tokensUsedCompletion: 0,
      });
      return {
        delegationId,
        profile: profile.name,
        status: 'failed',
        result: null,
        error: err,
        tokenUsage: { prompt: 0, completion: 0, total: 0 },
        durationMs: Date.now() - startTime,
        subDelegations: [],
      };
    }

    const p = profile as any;
    const command: string = p.command;
    if (!command || typeof command !== 'string') {
      throw new Error('Binary agent profile missing "command" field');
    }
    // Reject shell metacharacters in command to prevent command injection
    if (/[;&|`$(){}!<>\\]/.test(command)) {
      throw new Error(`Binary agent command contains forbidden characters: ${command}`);
    }

    const commandArgs: string[] = (p.commandArgs ?? []).map((a: unknown) => String(a));
    // Reject shell metacharacters in args (backtick, $, etc.)
    for (const arg of commandArgs) {
      if (/[`$]/.test(arg)) {
        throw new Error(`Binary agent argument contains forbidden characters: ${arg}`);
      }
    }

    // Build a minimal environment — do NOT leak parent process.env wholesale
    const SAFE_ENV_KEYS = [
      'PATH',
      'HOME',
      'USER',
      'LANG',
      'LC_ALL',
      'TZ',
      'TERM',
      'TMPDIR',
      'NODE_ENV',
    ];
    const baseEnv: Record<string, string> = {};
    for (const key of SAFE_ENV_KEYS) {
      if (process.env[key]) baseEnv[key] = process.env[key]!;
    }
    const commandEnv: Record<string, string> = { ...baseEnv, ...(p.commandEnv ?? {}) };

    const payload = JSON.stringify({
      delegationId,
      task: params.task,
      context: params.context,
      tokenBudget: params.maxTokenBudget,
    });

    await this.deps.extensionManager?.emit('agent:binary-before-execute', {
      event: 'agent:binary-before-execute',
      data: { delegationId, profileName: profile.name, command, commandArgs, task: params.task },
      timestamp: Date.now(),
    });

    try {
      const result = await new Promise<string>((resolve, reject) => {
        const child = spawn(command, commandArgs, {
          env: commandEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';
        let settled = false;

        const killChild = (reason: string) => {
          if (settled) return;
          settled = true;
          child.kill('SIGTERM');
          // Force-kill after 5 s grace if the process ignores SIGTERM
          const forceKill = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              /* already exited */
            }
          }, 5000);
          if (forceKill.unref) forceKill.unref();
          reject(new Error(reason));
        };

        // Timeout kill
        const timeoutHandle = setTimeout(() => {
          killChild(`Binary agent timed out after ${timeoutMs}ms`);
        }, timeoutMs);

        // Abort-signal kill
        if (signal.aborted) {
          clearTimeout(timeoutHandle);
          killChild('Delegation aborted before binary execution');
        } else {
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timeoutHandle);
              killChild('Delegation aborted');
            },
            { once: true }
          );
        }

        const MAX_OUTPUT_BYTES = 10 * 1024 * 1024; // 10 MB cap
        child.stdout.on('data', (d: Buffer) => {
          if (stdout.length < MAX_OUTPUT_BYTES) {
            stdout += d.toString();
          }
        });
        child.stderr.on('data', (d: Buffer) => {
          if (stderr.length < MAX_OUTPUT_BYTES) {
            stderr += d.toString();
          }
        });

        child.on('error', (err) => {
          clearTimeout(timeoutHandle);
          settled = true;
          reject(err);
        });

        child.on('close', (code) => {
          clearTimeout(timeoutHandle);
          if (settled) return;
          settled = true;
          if (code !== 0) {
            reject(new Error(`Binary exited with code ${code}: ${stderr}`));
            return;
          }
          try {
            const parsed = JSON.parse(stdout.trim());
            resolve(typeof parsed.result === 'string' ? parsed.result : JSON.stringify(parsed));
          } catch {
            resolve(stdout.trim());
          }
        });

        child.stdin.write(payload + '\n');
        child.stdin.end();
      });

      await this.deps.extensionManager?.emit('agent:binary-after-execute', {
        event: 'agent:binary-after-execute',
        data: {
          delegationId,
          profileName: profile.name,
          result,
          status: 'completed',
          durationMs: Date.now() - startTime,
        },
        timestamp: Date.now(),
      });

      await this.storage.updateDelegation(delegationId, {
        status: 'completed',
        result,
        tokensUsedPrompt: 0,
        tokensUsedCompletion: 0,
        completedAt: Date.now(),
      });

      return {
        delegationId,
        profile: profile.name,
        status: 'completed',
        result,
        error: null,
        tokenUsage: { prompt: 0, completion: 0, total: 0 },
        durationMs: Date.now() - startTime,
        subDelegations: [],
      };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Binary execution failed';
      await this.deps.extensionManager?.emit('agent:binary-after-execute', {
        event: 'agent:binary-after-execute',
        data: {
          delegationId,
          profileName: profile.name,
          result: null,
          status: 'failed',
          durationMs: Date.now() - startTime,
          error: errorMsg,
        },
        timestamp: Date.now(),
      });
      throw err;
    }
  }

  /**
   * Execute an 'mcp-bridge' profile: call a named MCP tool with a Mustache-style
   * template interpolated input. Zero LLM token cost.
   */
  private async executeMcpBridgeDelegation(
    delegationId: string,
    profile: AgentProfile,
    params: DelegationParams,
    startTime: number,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<DelegationResult> {
    if (!this.deps.mcpClient) {
      const err = 'MCP client not available — cannot execute mcp-bridge delegation';
      await this.storage.updateDelegation(delegationId, {
        status: 'failed',
        error: err,
        completedAt: Date.now(),
        tokensUsedPrompt: 0,
        tokensUsedCompletion: 0,
      });
      return {
        delegationId,
        profile: profile.name,
        status: 'failed',
        result: null,
        error: err,
        tokenUsage: { prompt: 0, completion: 0, total: 0 },
        durationMs: Date.now() - startTime,
        subDelegations: [],
      };
    }

    const p = profile as any;
    const mcpTool: string = p.mcpTool ?? '';
    const templateStr: string = p.mcpToolInput ?? '{"task":"{{task}}","context":"{{context}}"}';

    // Simple Mustache-style template interpolation
    const insideQuotes = (text: string) => JSON.stringify(text).slice(1, -1);
    const interpolated = templateStr
      .replace(/\{\{task\}\}/g, () => insideQuotes(params.task))
      .replace(/\{\{context\}\}/g, () => insideQuotes(params.context ?? ''));

    let toolInput: Record<string, unknown>;
    try {
      toolInput = JSON.parse(interpolated);
    } catch (parseErr) {
      const err =
        `mcp-bridge profile "${profile.name}" mcpToolInput produced invalid JSON after interpolation. ` +
        `Check the template for unescaped characters. ` +
        `Template: ${templateStr}`;
      this.deps.logger.warn(
        {
          mcpTool,
          template: templateStr,
          interpolated,
          error: String(parseErr),
        },
        'MCP bridge template interpolation failed'
      );
      await this.storage.updateDelegation(delegationId, {
        status: 'failed',
        error: err,
        completedAt: Date.now(),
        tokensUsedPrompt: 0,
        tokensUsedCompletion: 0,
      });
      return {
        delegationId,
        profile: profile.name,
        status: 'failed',
        result: null,
        error: err,
        tokenUsage: { prompt: 0, completion: 0, total: 0 },
        durationMs: Date.now() - startTime,
        subDelegations: [],
      };
    }

    const mcpBridgeToolDef = [...(await this.usableMcpTools([mcpTool])).values()][0];
    if (!mcpBridgeToolDef) {
      const err =
        `MCP tool "${mcpTool}" not found in any connected server, or switched off — ` +
        `ensure the MCP server is running, the tool name is correct, and the tool is ` +
        `enabled in the MCP settings and for the personality`;
      await this.storage.updateDelegation(delegationId, {
        status: 'failed',
        error: err,
        completedAt: Date.now(),
        tokensUsedPrompt: 0,
        tokensUsedCompletion: 0,
      });
      return {
        delegationId,
        profile: profile.name,
        status: 'failed',
        result: null,
        error: err,
        tokenUsage: { prompt: 0, completion: 0, total: 0 },
        durationMs: Date.now() - startTime,
        subDelegations: [],
      };
    }

    await this.deps.extensionManager?.emit('agent:mcp-bridge-before-execute', {
      event: 'agent:mcp-bridge-before-execute',
      data: { delegationId, profileName: profile.name, mcpTool, toolInput, task: params.task },
      timestamp: Date.now(),
    });

    const mcpResultRaw = await Promise.race([
      this.deps.mcpClient.callTool(mcpBridgeToolDef.serverId, mcpTool, toolInput),
      new Promise<never>((_, reject) =>
        setTimeout(() => {
          reject(new Error('MCP bridge timeout'));
        }, timeoutMs)
      ),
      new Promise<never>((_, reject) => {
        if (signal.aborted) reject(new Error('Delegation aborted'));
        signal.addEventListener(
          'abort',
          () => {
            reject(new Error('Delegation aborted'));
          },
          { once: true }
        );
      }),
    ]);

    const result = typeof mcpResultRaw === 'string' ? mcpResultRaw : JSON.stringify(mcpResultRaw);
    if ((mcpResultRaw as { isError?: boolean } | null)?.isError) {
      throw new Error(`MCP tool error: ${result}`);
    }

    await this.deps.extensionManager?.emit('agent:mcp-bridge-after-execute', {
      event: 'agent:mcp-bridge-after-execute',
      data: {
        delegationId,
        profileName: profile.name,
        mcpTool,
        result,
        status: 'completed',
        durationMs: Date.now() - startTime,
      },
      timestamp: Date.now(),
    });

    await this.storage.updateDelegation(delegationId, {
      status: 'completed',
      result,
      tokensUsedPrompt: 0,
      tokensUsedCompletion: 0,
      completedAt: Date.now(),
    });

    return {
      delegationId,
      profile: profile.name,
      status: 'completed',
      result,
      error: null,
      tokenUsage: { prompt: 0, completion: 0, total: 0 },
      durationMs: Date.now() - startTime,
      subDelegations: [],
    };
  }

  private static readonly MAX_RESULT_TREE_DEPTH = 20;

  private async buildResultFromRecord(
    record: DelegationRecord,
    depth = 0
  ): Promise<DelegationResult> {
    if (depth >= SubAgentManager.MAX_RESULT_TREE_DEPTH) {
      // Prevent unbounded recursion — return leaf node without children
      const profile = await this.storage.getProfile(record.profileId);
      return {
        delegationId: record.id,
        profile: profile?.name ?? record.profileId,
        status: record.status,
        result: record.result,
        error: record.error,
        tokenUsage: {
          prompt: record.tokensUsedPrompt,
          completion: record.tokensUsedCompletion,
          total: record.tokensUsedPrompt + record.tokensUsedCompletion,
        },
        durationMs:
          record.completedAt && record.startedAt ? record.completedAt - record.startedAt : 0,
        subDelegations: [],
      };
    }

    const children = await this.storage.getDelegationTree(record.id);
    const childResults: DelegationResult[] = [];
    for (const child of children) {
      if (child.id !== record.id && child.parentDelegationId === record.id) {
        childResults.push(await this.buildResultFromRecord(child, depth + 1));
      }
    }

    const profile = await this.storage.getProfile(record.profileId);
    return {
      delegationId: record.id,
      profile: profile?.name ?? record.profileId,
      status: record.status,
      result: record.result,
      error: record.error,
      tokenUsage: {
        prompt: record.tokensUsedPrompt,
        completion: record.tokensUsedCompletion,
        total: record.tokensUsedPrompt + record.tokensUsedCompletion,
      },
      durationMs:
        record.completedAt && record.startedAt ? record.completedAt - record.startedAt : 0,
      subDelegations: childResults,
    };
  }

  private async auditRecord(event: string, metadata: Record<string, unknown>): Promise<void> {
    try {
      await this.deps.auditChain.record({
        event,
        level: 'info',
        message: `Sub-agent delegation: ${event}`,
        metadata,
      });
    } catch {
      this.deps.logger.warn({ event }, 'Failed to record delegation audit event');
    }
  }
}

class DelegationTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Delegation timed out after ${timeoutMs}ms`);
    this.name = 'DelegationTimeoutError';
  }
}
