/**
 * DelegationModule — owns sub-agent, swarm, team, council, workflow managers
 * and their storages.
 *
 * Extracted from SecureYeoman bootDelegationChain() and related fields.
 */

import { getSecret } from '../config/loader.js';
import { BaseModule } from './types.js';
import { SubAgentStorage } from '../agents/storage.js';
import { SubAgentManager } from '../agents/manager.js';
import { SwarmStorage } from '../agents/swarm-storage.js';
import { SwarmManager } from '../agents/swarm-manager.js';
import { TeamStorage } from '../agents/team-storage.js';
import { TeamManager } from '../agents/team-manager.js';
import { CouncilStorage } from '../agents/council-storage.js';
import { CouncilManager } from '../agents/council-manager.js';
import { WorkflowStorage } from '../workflow/workflow-storage.js';
import { WorkflowManager } from '../workflow/workflow-manager.js';
import { WorkflowVersionStorage } from '../workflow/workflow-version-storage.js';
import { WorkflowVersionManager } from '../workflow/workflow-version-manager.js';
import type { AuditChain } from '../logging/audit-chain.js';
import type { BrainManager } from '../brain/manager.js';
import type { McpClientManager } from '../mcp/client.js';
import type { AlertManager } from '../telemetry/alert-manager.js';
import type { TrainingModule } from './training-module.js';
import type { MarketplaceManager } from '../marketplace/manager.js';
import type { SoulManager } from '../soul/manager.js';
import type { AuthService } from '../security/auth.js';
import type { CodeExecutionManager } from '../execution/manager.js';
import type { ScheduleOwner } from '../workflow/workflow-schedules.js';
import type { WorkflowRun } from '@secureyeoman/shared';
import type { PublishEvent } from '../events/types.js';
import type { ProviderAccountManager } from '../ai/provider-account-manager.js';
import { actingPersonality, loadActingPersonality } from '../ai/mcp-tool-selection.js';
import { getCreationTools } from '../soul/creation-tools.js';
import { toErrorMessage } from '../utils/errors.js';

export interface DelegationModuleDeps {
  getAuditChain: () => AuditChain | null;
  getBrainManager: () => BrainManager | null;
  getMcpClientManager: () => McpClientManager | null;
  getAlertManager: () => AlertManager | null;
  getTrainingMod: () => TrainingModule | null;
  getMarketplaceManager: () => MarketplaceManager | null;
  getSoulManager: () => SoulManager | null;
  getAuthService: () => AuthService | null;
  getExecutionManager: () => CodeExecutionManager | null;
  getProviderAccountManager: () => ProviderAccountManager | null;
  /** Called with each workflow run that was created, or whose status changed */
  onWorkflowRun: (run: WorkflowRun) => void;
  publishEvent: PublishEvent;
}

export class DelegationModule extends BaseModule {
  private subAgentStorage: SubAgentStorage | null = null;
  private subAgentManager: SubAgentManager | null = null;
  private swarmStorage: SwarmStorage | null = null;
  private swarmManager: SwarmManager | null = null;
  private teamStorage: TeamStorage | null = null;
  private teamManager: TeamManager | null = null;
  private councilStorage: CouncilStorage | null = null;
  private councilManager: CouncilManager | null = null;
  private workflowStorage: WorkflowStorage | null = null;
  private workflowManager: WorkflowManager | null = null;
  private workflowVersionStorage: WorkflowVersionStorage | null = null;
  private workflowVersionManager: WorkflowVersionManager | null = null;

  constructor(private readonly deps: DelegationModuleDeps) {
    super();
  }

  /** No-op doInit — delegation is lazy-booted via boot(). */
  protected async doInit(): Promise<void> {
    // Module context (config, logger) is set by BaseModule.init().
    // Actual initialization happens in boot() when delegation is needed.
  }

  /** Returns true if the delegation chain has been booted. */
  isBooted(): boolean {
    return this.subAgentManager !== null;
  }

  /**
   * Boot (or re-boot) the full delegation chain.
   * Called at startup when delegation is needed, and lazily when
   * the security policy is toggled on via updateSecurityPolicy().
   */
  async boot(): Promise<void> {
    try {
      if (!this.subAgentStorage) {
        this.subAgentStorage = new SubAgentStorage();
      }
      this.subAgentManager = new SubAgentManager(this.config.delegation, {
        storage: this.subAgentStorage,
        aiClientConfig: {
          model: this.config.model,
          retryConfig: {
            maxRetries: this.config.model.maxRetries,
            baseDelayMs: this.config.model.retryDelayMs,
          },
        },
        aiClientDeps: {
          auditChain: this.deps.getAuditChain() ?? undefined,
          logger: this.logger.child({ component: 'SubAgentAI' }),
          getProviderAccountManager: this.deps.getProviderAccountManager,
        },
        mcpClient: this.deps.getMcpClientManager() ?? undefined,
        auditChain: this.deps.getAuditChain()!,
        logger: this.logger.child({ component: 'SubAgentManager' }),
        brainManager: this.deps.getBrainManager() ?? undefined,
        securityConfig: this.config.security,
      });
      await this.subAgentManager.initialize();
      this.logger.debug('Sub-agent delegation system initialized');

      // Swarm manager
      try {
        if (!this.swarmStorage) {
          this.swarmStorage = new SwarmStorage();
        }
        const subMgr = this.subAgentManager;
        this.swarmManager = new SwarmManager({
          storage: this.swarmStorage,
          subAgentManager: subMgr,
          logger: this.logger.child({ component: 'SwarmManager' }),
        });
        await this.swarmManager.initialize();
        this.logger.debug('Swarm manager initialized');
      } catch (swarmError) {
        this.logger.warn(
          {
            error: toErrorMessage(swarmError),
          },
          'Swarm manager initialization failed (non-fatal)'
        );
      }

      // Team manager
      try {
        if (!this.teamStorage) {
          this.teamStorage = new TeamStorage();
        }
        const subMgr = this.subAgentManager;
        this.teamManager = new TeamManager({
          storage: this.teamStorage,
          subAgentManager: subMgr,
          aiClientConfig: {
            model: this.config.model,
            retryConfig: {
              maxRetries: this.config.model.maxRetries,
              baseDelayMs: this.config.model.retryDelayMs,
            },
          },
          aiClientDeps: {
            auditChain: this.deps.getAuditChain() ?? undefined,
            logger: this.logger.child({ component: 'TeamManagerAI' }),
            getProviderAccountManager: this.deps.getProviderAccountManager,
          },
          auditChain: this.deps.getAuditChain(),
          logger: this.logger.child({ component: 'TeamManager' }),
        });
        await this.teamManager.initialize();
        this.logger.debug('Team manager initialized');
      } catch (teamError) {
        this.logger.warn(
          {
            error: toErrorMessage(teamError),
          },
          'Team manager initialization failed (non-fatal)'
        );
      }

      // Council manager
      try {
        if (!this.councilStorage) {
          this.councilStorage = new CouncilStorage();
        }
        const subMgrCouncil = this.subAgentManager;
        this.councilManager = new CouncilManager({
          storage: this.councilStorage,
          subAgentManager: subMgrCouncil,
          aiClientConfig: {
            model: this.config.model,
          },
          aiClientDeps: {
            auditChain: this.deps.getAuditChain() ?? undefined,
            logger: this.logger.child({ component: 'CouncilManagerAI' }),
            getProviderAccountManager: this.deps.getProviderAccountManager,
          },
          logger: this.logger.child({ component: 'CouncilManager' }),
        });
        await this.councilManager.initialize();
        this.logger.debug('Council manager initialized');
      } catch (councilError) {
        this.logger.warn(
          {
            error: toErrorMessage(councilError),
          },
          'Council manager initialization failed (non-fatal)'
        );
      }

      // Workflow manager
      try {
        this.workflowStorage ??= this.openWorkflowStorage();
        const subMgr2 = this.subAgentManager;

        // Workflow version tracking (Phase 114)
        this.workflowVersionStorage = new WorkflowVersionStorage();
        this.workflowVersionManager = new WorkflowVersionManager({
          versionStorage: this.workflowVersionStorage,
          workflowStorage: this.workflowStorage,
        });

        const { deps } = this;
        this.workflowManager?.stop();
        this.workflowManager = new WorkflowManager({
          storage: this.workflowStorage,
          subAgentManager: subMgr2,
          swarmManager: this.swarmManager,
          auditChain: deps.getAuditChain(),
          logger: this.logger.child({ component: 'WorkflowManager' }),
          // Getters, as most of these are made later than this module
          get dataCurationManager() {
            return deps.getTrainingMod()?.getDataCurationManager() ?? null;
          },
          get distillationManager() {
            return deps.getTrainingMod()?.getDistillationManager() ?? null;
          },
          get finetuneManager() {
            return deps.getTrainingMod()?.getFinetuneManager() ?? null;
          },
          get evaluationManager() {
            return deps.getTrainingMod()?.getEvaluationManager() ?? null;
          },
          get approvalManager() {
            return deps.getTrainingMod()?.getPipelineApprovalManager() ?? null;
          },
          get lineageStorage() {
            return deps.getTrainingMod()?.getPipelineLineageStorage() ?? null;
          },
          get alertManager() {
            return deps.getAlertManager();
          },
          get executionManager() {
            return deps.getExecutionManager();
          },
          get mcpClient() {
            return deps.getMcpClientManager();
          },
          get brainManager() {
            return deps.getBrainManager();
          },
          securityConfig: this.config.security,
          workflowVersionManager: this.workflowVersionManager,
          councilManager: this.councilManager,
          cicdConfig: {
            githubToken: getSecret('GITHUB_TOKEN') ?? getSecret('GH_TOKEN'),
            githubApiUrl: process.env.SY_GITHUB_API_URL,
            gitlabUrl: process.env.GITLAB_URL,
            gitlabToken: getSecret('GITLAB_TOKEN'),
          },
          runAs: (owner, work) => this.runAs(owner, work),
        });
        await this.workflowManager.initialize();
        this.logger.debug('Workflow manager initialized');

        // Wire into marketplace for community sync
        this.deps.getMarketplaceManager()?.setDelegationManagers({
          workflowManager: this.workflowManager,
          swarmManager: this.swarmManager ?? undefined,
          councilManager: this.councilManager ?? undefined,
          soulManager: this.deps.getSoulManager() ?? undefined,
        });
      } catch (workflowError) {
        this.logger.warn(
          {
            error: toErrorMessage(workflowError),
          },
          'Workflow manager initialization failed (non-fatal)'
        );
      }
    } catch (error) {
      this.logger.warn(
        {
          error: toErrorMessage(error),
        },
        'Sub-agent delegation initialization failed (non-fatal)'
      );
    }
  }

  /**
   * Start a scheduled workflow for whoever set it up, if they could start it now. A
   * personality that did it alone needs its own switch for workflows.
   */
  private async runAs(
    { userId, role, personalityId }: ScheduleOwner,
    work: () => Promise<unknown>
  ): Promise<void> {
    if (userId) {
      const auth = this.deps.getAuthService();
      if (!auth) throw new Error('The rights of the user cannot be checked');
      await auth.requirePermission(userId, role ?? '', { resource: 'workflows', action: 'write' });
    }
    if (!personalityId) {
      await work();
      return;
    }
    const soul = this.deps.getSoulManager();
    const body = (await soul?.getPersonality(personalityId))?.body;
    if (!soul || !body) throw new Error('The personality that set it up is gone');
    if (body.resourcePolicy?.emergencyStop) {
      throw new Error('Emergency stop is active for the personality that set it up');
    }
    const tools = getCreationTools(body.creationConfig, body.enabled);
    if (!userId && !tools.some(({ name }) => name === 'trigger_workflow')) {
      throw new Error('The personality that set it up may not start workflows any more');
    }
    await actingPersonality.run(await loadActingPersonality(soul, personalityId), work);
  }

  private openWorkflowStorage(): WorkflowStorage {
    const storage = new WorkflowStorage(this.deps.onWorkflowRun);
    storage.setEventPublisher(this.deps.publishEvent);
    return storage;
  }

  /**
   * Ensure workflow and swarm storages exist and seed templates.
   * Called even when delegation is not booted, so marketplace shows templates.
   */
  async seedTemplates(): Promise<void> {
    this.workflowStorage ??= this.openWorkflowStorage();
    const { BUILTIN_WORKFLOW_TEMPLATES } = await import('../workflow/workflow-templates.js');
    await this.workflowStorage.seedBuiltinWorkflows(BUILTIN_WORKFLOW_TEMPLATES);

    if (!this.swarmStorage) {
      this.swarmStorage = new SwarmStorage();
    }
    await this.swarmStorage.seedBuiltinTemplates();
  }

  async cleanup(): Promise<void> {
    if (this.subAgentStorage) {
      this.subAgentStorage.close();
      this.subAgentStorage = null;
      this.subAgentManager = null;
    }
    if (this.swarmStorage) {
      this.swarmStorage.close();
      this.swarmStorage = null;
      this.swarmManager = null;
    }
    if (this.teamStorage) {
      this.teamStorage.close();
      this.teamStorage = null;
      this.teamManager = null;
    }
    if (this.councilStorage) {
      this.councilStorage.close();
      this.councilStorage = null;
      this.councilManager = null;
    }
    this.workflowManager?.stop();
    if (this.workflowStorage) {
      this.workflowStorage.close();
      this.workflowStorage = null;
      this.workflowManager = null;
    }
    if (this.workflowVersionStorage) {
      this.workflowVersionStorage.close();
      this.workflowVersionStorage = null;
      this.workflowVersionManager = null;
    }
  }

  // --- Getters ---
  getSubAgentStorage(): SubAgentStorage | null {
    return this.subAgentStorage;
  }
  getSubAgentManager(): SubAgentManager | null {
    return this.subAgentManager;
  }
  getSwarmStorage(): SwarmStorage | null {
    return this.swarmStorage;
  }
  getSwarmManager(): SwarmManager | null {
    return this.swarmManager;
  }
  getTeamStorage(): TeamStorage | null {
    return this.teamStorage;
  }
  getTeamManager(): TeamManager | null {
    return this.teamManager;
  }
  getCouncilStorage(): CouncilStorage | null {
    return this.councilStorage;
  }
  getCouncilManager(): CouncilManager | null {
    return this.councilManager;
  }
  getWorkflowStorage(): WorkflowStorage | null {
    return this.workflowStorage;
  }
  getWorkflowManager(): WorkflowManager | null {
    return this.workflowManager;
  }
  getWorkflowVersionStorage(): WorkflowVersionStorage | null {
    return this.workflowVersionStorage;
  }
  getWorkflowVersionManager(): WorkflowVersionManager | null {
    return this.workflowVersionManager;
  }
}
