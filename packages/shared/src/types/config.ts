/**
 * Configuration Types for SecureYeoman
 *
 * Security considerations:
 * - Secret values are never stored in config, only references (env vars)
 * - All paths are validated to prevent path traversal
 * - Timeouts and limits have maximum bounds
 */

import { z } from 'zod';
import {
  SoulConfigSchema,
  BrainConfigSchema,
  SpiritConfigSchema,
  BodyConfigSchema,
  CommsConfigSchema,
  HeartbeatConfigSchema,
  ExternalBrainConfigSchema,
} from './soul.js';
import { ContentGuardrailConfigSchema } from './content-guardrail.js';
import { GuardrailPipelineConfigSchema } from './guardrail-pipeline.js';
import { AgentReplayConfigSchema } from './agent-replay.js';
import { PolicyAsCodeConfigSchema } from './policy-as-code.js';
import { IacConfigSchema } from './iac.js';
import { ChaosEngineeringConfigSchema } from './chaos-engineering.js';
import { FederatedLearningConfigSchema } from './federated-learning.js';
import { SandboxProfileNameSchema } from './sandbox-profiles.js';
import { PretrainingConfigSchema } from './pretrain.js';
import { ExternalizationPolicySchema } from './sandbox-scanning.js';
import { deepPartial } from './deep-partial.js';

// ─── History Compression Config ─────────────────────────────────
export const HistoryCompressionConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    tiers: z
      .object({
        messagePct: z.number().min(0).max(100).default(50),
        topicPct: z.number().min(0).max(100).default(30),
        bulkPct: z.number().min(0).max(100).default(20),
      })
      .prefault({}),
    maxMessageChars: z.number().int().positive().default(100000),
    topicSummaryTokens: z.number().int().positive().default(200),
    bulkSummaryTokens: z.number().int().positive().default(300),
    bulkMergeSize: z.number().int().positive().default(5),
    topicBoundary: z
      .object({
        keywords: z
          .array(z.string())
          .default(['new topic', "let's move on", 'moving on', 'anyway', 'switching to']),
        silenceMinutes: z.number().positive().default(15),
        tokenThreshold: z.number().int().positive().default(2000),
      })
      .prefault({}),
    model: z.string().nullable().default(null),
  })
  .prefault({});

export type HistoryCompressionConfig = z.infer<typeof HistoryCompressionConfigSchema>;

export const ConversationConfigSchema = z
  .object({
    compression: HistoryCompressionConfigSchema,
  })
  .prefault({});

export type ConversationConfig = z.infer<typeof ConversationConfigSchema>;
import { McpConfigSchema } from './mcp.js';
import { DelegationConfigSchema } from './delegation.js';
import { ProactiveConfigSchema } from './proactive.js';
import { MultimodalConfigSchema } from './multimodal.js';

// ─── Extension Hooks Config (Phase 6.4a) ──────────────────────────
export const ExtensionConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    directory: z.string().default('./extensions'),
    allowWebhooks: z.boolean().default(false),
    webhookTimeout: z.number().int().positive().max(30000).default(5000),
    maxHooksPerPoint: z.number().int().positive().max(50).default(10),
  })
  .prefault({});

export type ExtensionConfig = z.infer<typeof ExtensionConfigSchema>;

// ─── Code Execution Config (Phase 6.4b) ───────────────────────────
export const ExecutionConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    allowedRuntimes: z.array(z.enum(['node', 'python', 'shell'])).default(['node']),
    sessionTimeout: z.number().int().positive().default(1800000),
    maxConcurrent: z.number().int().positive().max(20).default(5),
    approvalPolicy: z.enum(['none', 'first-time', 'always']).default('first-time'),
    secretPatterns: z.array(z.string()).default([]),
  })
  .prefault({});

export type ExecutionConfig = z.infer<typeof ExecutionConfigSchema>;

// ─── A2A Protocol Config (Phase 6.5 + Phase 137 cross-cluster) ────────
export const A2AConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    discoveryMethod: z.enum(['mdns', 'manual', 'hybrid']).default('manual'),
    trustedPeers: z.array(z.string()).default([]),
    port: z.number().int().min(1024).max(65535).default(18790),
    maxPeers: z.number().int().positive().max(100).default(20),
    /** Cross-cluster federation (Phase 137). */
    federation: z
      .object({
        /** Enable cross-cluster agent discovery and delegation. */
        enabled: z.boolean().default(false),
        /** This cluster's unique identifier. */
        clusterId: z.string().default(''),
        /** This cluster's region label (e.g., 'us-east-1', 'eu-west-1'). */
        region: z.string().default(''),
        /** Remote cluster endpoints for federated discovery. */
        remoteClusters: z
          .array(
            z.object({
              clusterId: z.string().min(1),
              region: z.string().min(1),
              url: z.string().min(1),
              /** Shared secret for inter-cluster auth (env var name). */
              secretEnv: z.string().optional(),
            })
          )
          .default([]),
        /** Allow conversation content to cross cluster boundaries. Default false (metadata only). */
        allowContentReplication: z.boolean().default(false),
      })
      .prefault({}),
  })
  .prefault({});

export type A2AConfig = z.infer<typeof A2AConfigSchema>;

// Safe path validation (no path traversal)
const SafePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((path) => !path.includes('..') && !path.includes('\0'), {
    message: 'Path contains forbidden characters',
  });

// Environment variable reference (for secrets)
const EnvVarRefSchema = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]*$/, 'Must be a valid environment variable name');

// ─── Read Replica Config (Phase 137 — HA) ────────────────────────────
export const ReadReplicaConfigSchema = z.object({
  host: z.string().min(1),
  port: z.number().default(5432),
  /** Override user for replica (e.g. read-only user). Falls back to primary user. */
  user: z.string().optional(),
  /** Override password env var for replica. Falls back to primary passwordEnv. */
  passwordEnv: z.string().optional(),
});

export type ReadReplicaConfig = z.infer<typeof ReadReplicaConfigSchema>;

// Database configuration
export const DatabaseConfigSchema = z
  .object({
    host: z.string().default('localhost'),
    port: z.number().default(5432),
    database: z.string().default('secureyeoman'),
    user: z.string().default('secureyeoman'),
    passwordEnv: z.string().default('POSTGRES_PASSWORD'),
    ssl: z.boolean().default(false),
    /** Max PostgreSQL connections in the pool. Increase for multi-user/SaaS deployments. */
    poolSize: z.number().default(10),
    /** Read replicas for routing read-only queries. Empty = all queries go to primary. */
    readReplicas: z.array(ReadReplicaConfigSchema).default([]),
    /** Pool size per read replica. Default 5. */
    replicaPoolSize: z.number().int().min(1).max(50).default(5),
    /** Maximum acceptable replication lag in milliseconds. Replicas beyond this are skipped. Default 10s. */
    maxReplicationLagMs: z.number().int().positive().default(10_000),
  })
  .prefault({});

export type DatabaseConfig = z.infer<typeof DatabaseConfigSchema>;

// Core configuration
export const CoreConfigSchema = z.object({
  name: z.string().default('SecureYeoman'),
  environment: z.enum(['development', 'staging', 'production']).default('development'),
  logLevel: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
  workspace: SafePathSchema.default('~/.secureyeoman/workspace'),
  dataDir: SafePathSchema.default('~/.secureyeoman/data'),
  database: DatabaseConfigSchema,
});

export type CoreConfig = z.infer<typeof CoreConfigSchema>;

// Security sub-schemas with defaults
const RbacConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    defaultRole: z.enum(['admin', 'operator', 'auditor', 'viewer']).default('viewer'),
  })
  .prefault({});

const EncryptionConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    algorithm: z.enum(['aes-256-gcm']).default('aes-256-gcm'),
    keyEnv: EnvVarRefSchema.default('SECUREYEOMAN_ENCRYPTION_KEY'),
  })
  .prefault({});

export const SandboxProxyCredentialSchema = z.object({
  host: z.string().min(1),
  headerName: z.string().min(1),
  headerValue: z.string().min(1),
});

const SandboxConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    technology: z
      .enum([
        'auto',
        'seccomp',
        'landlock',
        'gvisor',
        'wasm',
        'sgx',
        'sev',
        'firecracker',
        'agnos',
        'none',
      ])
      .default('auto'),
    /** Firecracker microVM settings. Only used when technology is 'firecracker' or 'auto' with Firecracker available. */
    firecracker: z
      .object({
        /** Path to firecracker binary. Auto-detected from PATH if not set. */
        firecrackerPath: z.string().optional(),
        /** Path to jailer binary. Auto-detected from PATH if not set. */
        jailerPath: z.string().optional(),
        /** Path to uncompressed Linux kernel image (vmlinux). */
        kernelPath: z.string().optional(),
        /** Path to root filesystem image (ext4). */
        rootfsPath: z.string().optional(),
        /** Guest memory size in MB. */
        memorySizeMb: z.number().int().positive().max(4096).default(128),
        /** Number of virtual CPUs. */
        vcpuCount: z.number().int().positive().max(32).default(1),
        /** Enable jailer hardening (cgroup + seccomp + chroot). Default: true if jailer available. */
        useJailer: z.boolean().optional(),
        /** Enable network inside the microVM. */
        enableNetwork: z.boolean().default(false),
      })
      .prefault({}),
    allowedReadPaths: z.array(z.string()).default([]),
    allowedWritePaths: z.array(z.string()).default([]),
    maxMemoryMb: z.number().int().positive().max(4096).default(1024),
    maxCpuPercent: z.number().int().positive().max(100).default(50),
    maxFileSizeMb: z.number().int().positive().max(10240).default(100),
    networkAllowed: z.boolean().default(true),
    /** Active sandbox profile name. Overrides individual settings when set. */
    activeProfile: SandboxProfileNameSchema.optional(),
    credentialProxy: z
      .object({
        enabled: z.boolean().default(false),
        credentials: z.array(SandboxProxyCredentialSchema).default([]),
        allowedHosts: z.array(z.string()).default([]),
        requestTimeoutMs: z.number().int().positive().max(60000).default(10000),
      })
      .prefault({}),
  })
  .prefault({});

const RateLimitingConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    defaultWindowMs: z.number().int().positive().max(3600000).default(60000),
    defaultMaxRequests: z.number().int().positive().max(10000).default(100),
    /** Max login attempts per IP within the login window (default: 5). Set higher in dev. */
    authLoginMaxAttempts: z.number().int().positive().max(1000).default(5),
    /** Login rate-limit window in ms (default: 900000 = 15 min). */
    authLoginWindowMs: z.number().int().positive().max(86400000).default(900000),
    redisUrl: z.string().url().optional(),
    /** Key prefix; the limiter falls back to `secureyeoman:rl` when unset. */
    redisPrefix: z.string().max(64).optional(),
    adaptive: z
      .object({
        enabled: z.boolean().default(false),
        sampleIntervalMs: z.number().int().positive().default(5000),
        cpuWeight: z.number().min(0).max(1).default(0.4),
        memoryWeight: z.number().min(0).max(1).default(0.3),
        eventLoopWeight: z.number().min(0).max(1).default(0.3),
        elevatedThreshold: z.number().min(0).max(1).default(0.4),
        criticalThreshold: z.number().min(0).max(1).default(0.7),
        elevatedMultiplier: z.number().min(0.1).max(1).default(0.7),
        criticalMultiplier: z.number().min(0.1).max(1).default(0.4),
      })
      .prefault({}),
  })
  .prefault({});

export type AdaptiveRateLimitConfig = z.infer<typeof RateLimitingConfigSchema>['adaptive'];

const InputValidationConfigSchema = z
  .object({
    maxInputLength: z.number().int().positive().max(10000000).default(100000), // 100KB
    maxFileSize: z.number().int().positive().max(104857600).default(10485760), // 10MB
    enableInjectionDetection: z.boolean().default(true),
    /**
     * Minimum weighted injection score (0–1) to trigger jailbreakAction.
     * Score is computed from matched pattern severities:
     * high=0.6, medium=0.35, low=0.15 — capped at 1.0.
     */
    jailbreakThreshold: z.number().min(0).max(1).default(0.5),
    /**
     * Action when injectionScore ≥ jailbreakThreshold:
     * block      — reject request (400 / SSE error event)
     * warn       — log to audit trail and allow request to proceed
     * audit_only — record score on message, no warning emitted
     */
    jailbreakAction: z.enum(['block', 'warn', 'audit_only']).default('block'),
  })
  .prefault({});

// Prompt-assembly injection guard — scans the fully assembled messages array before the LLM call.
// Catches indirect injection that survived the HTTP boundary (via memory, skills, spirit context, etc.).
const PromptGuardConfigSchema = z
  .object({
    /**
     * block — high-severity findings abort the request (HTTP 400 / SSE error).
     * warn  — findings are audit-logged but the request proceeds.
     * disabled — scanning is skipped entirely.
     * Default: block.
     */
    mode: z.enum(['block', 'warn', 'disabled']).default('block'),
  })
  .prefault({});

export type PromptGuardConfig = z.infer<typeof PromptGuardConfigSchema>;

// ResponseGuard configuration (Phase 54)
const ResponseGuardConfigSchema = z
  .object({
    mode: z.enum(['block', 'warn', 'disabled']).default('block'),
    /**
     * Trigram overlap ratio threshold [0, 1] that triggers a system prompt leak finding.
     * 0.3 = flag when ≥30% of the system prompt's trigrams appear in the response.
     * Only active when security.strictSystemPromptConfidentiality or per-personality override is true.
     */
    systemPromptLeakThreshold: z.number().min(0).max(1).default(0.3),
  })
  .prefault({});
export type ResponseGuardConfig = z.infer<typeof ResponseGuardConfigSchema>;

// LLMJudge configuration (Phase 54)
const LLMJudgeConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    model: z.string().optional(),
    triggers: z
      .object({
        automationLevels: z.array(z.string()).default(['supervised_auto']),
      })
      .prefault({}),
  })
  .prefault({});
export type LLMJudgeConfig = z.infer<typeof LLMJudgeConfigSchema>;

// Confidential Computing / TEE configuration
export const TeeConfigSchema = z
  .object({
    /** Enable TEE-aware provider selection and attestation checks. */
    enabled: z.boolean().default(false),
    /** Default TEE requirement level for AI providers. */
    providerLevel: z.enum(['off', 'optional', 'required']).default('off'),
    /** Attestation verification strategy. */
    attestationStrategy: z.enum(['none', 'cached', 'per_request']).default('none'),
    /** Cache TTL for attestation results in milliseconds. Default 1 hour. */
    attestationCacheTtlMs: z.number().int().positive().max(86_400_000).default(3_600_000),
    /** Action when attestation verification fails. */
    failureAction: z.enum(['block', 'warn', 'audit_only']).default('block'),

    /** Remote attestation provider configuration. */
    remoteAttestation: z
      .object({
        /** Azure MAA (Microsoft Azure Attestation) config. */
        azureMaa: z
          .object({
            enabled: z.boolean().default(false),
            tenantUrl: z.string().default(''),
            policyName: z.string().default('default'),
          })
          .prefault({}),
        /** NVIDIA Remote Attestation API config. */
        nvidiaRaa: z
          .object({
            enabled: z.boolean().default(false),
            endpoint: z.string().default(''),
          })
          .prefault({}),
        /** AWS Nitro Enclaves attestation config. */
        awsNitro: z
          .object({
            enabled: z.boolean().default(false),
            rootCaCertPath: z.string().default(''),
            expectedPcrs: z.record(z.string(), z.string()).default({}),
          })
          .prefault({}),
      })
      .prefault({}),

    /** TEE hardware detection and encrypted model configuration. */
    teeHardware: z
      .object({
        /** Enable Intel SGX enclave support. */
        sgxEnabled: z.boolean().default(false),
        /** Enable AMD SEV (Secure Encrypted Virtualization) support. */
        sevEnabled: z.boolean().default(false),
        /** Encrypted model storage configuration. */
        encryptedModels: z
          .object({
            enabled: z.boolean().default(false),
            keySource: z.enum(['tpm', 'tee', 'keyring']).default('keyring'),
          })
          .prefault({}),
      })
      .prefault({}),
  })
  .prefault({});

export type TeeConfig = z.infer<typeof TeeConfigSchema>;

// ─── Constitutional AI Config ──────────────────────────────────────────────

export const ConstitutionalPrincipleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1),
  /** Critique instruction — tells the LLM how to evaluate against this principle */
  critiquePrompt: z.string().min(1),
  /** Weight 0-1 for prioritizing this principle in revision. Default 1. */
  weight: z.number().min(0).max(1).default(1),
  /** Whether this principle is active */
  enabled: z.boolean().default(true),
});

export type ConstitutionalPrinciple = z.infer<typeof ConstitutionalPrincipleSchema>;

export const ConstitutionalConfigSchema = z
  .object({
    /** Enable constitutional AI self-critique and revision */
    enabled: z.boolean().default(false),
    /** Mode: 'online' revises before returning; 'offline' records pairs for training only */
    mode: z.enum(['online', 'offline']).default('offline'),
    /** Custom principles — merged with defaults when useDefaults is true */
    principles: z.array(ConstitutionalPrincipleSchema).default([]),
    /** Include built-in principles (helpfulness, harmlessness, honesty) */
    useDefaults: z.boolean().default(true),
    /** Also import hard boundaries from active organizational intent as principles */
    importIntentBoundaries: z.boolean().default(true),
    /** Model override for critique/revision calls (null = use same model as primary) */
    model: z.string().nullable().default(null),
    /** Temperature for critique calls (low for consistency) */
    critiqueTemperature: z.number().min(0).max(2).default(0.2),
    /** Maximum revision rounds before accepting */
    maxRevisionRounds: z.number().int().min(1).max(5).default(1),
    /** Record (original, revised) preference pairs for DPO training */
    recordPreferencePairs: z.boolean().default(true),
    /** Minimum number of critique findings to trigger revision (skip if below) */
    revisionThreshold: z.number().int().min(1).default(1),
  })
  .prefault({});

export type ConstitutionalConfig = z.infer<typeof ConstitutionalConfigSchema>;

// ─── Data Loss Prevention Config (Phase 136) ──────────────────────────
export const DlpConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    classification: z
      .object({
        enabled: z.boolean().default(true),
        defaultLevel: z
          .enum(['public', 'internal', 'confidential', 'restricted'])
          .default('internal'),
        keywords: z
          .object({
            restricted: z
              .array(z.string())
              .default(['top secret', 'classified', 'restricted', 'secret clearance']),
            confidential: z
              .array(z.string())
              .default(['confidential', 'proprietary', 'trade secret', 'internal only']),
          })
          .prefault({}),
        piiAsConfidential: z.boolean().default(true),
        autoClassifyOnIngest: z.boolean().default(true),
      })
      .prefault({}),
    scanning: z
      .object({
        enabled: z.boolean().default(true),
        defaultAction: z.enum(['block', 'warn', 'log']).default('warn'),
        scanIntegrations: z.boolean().default(true),
        scanWebhooks: z.boolean().default(true),
        scanEmails: z.boolean().default(true),
      })
      .prefault({}),
    retention: z
      .object({
        enabled: z.boolean().default(false),
        purgeIntervalHours: z.number().int().positive().default(24),
        defaults: z
          .object({
            conversation: z.number().int().positive().default(365),
            memory: z.number().int().positive().default(730),
            document: z.number().int().positive().default(730),
            knowledge: z.number().int().positive().default(1095),
            audit_log: z.number().int().positive().default(2555),
          })
          .prefault({}),
      })
      .prefault({}),
    watermarking: z
      .object({
        enabled: z.boolean().default(false),
        algorithm: z
          .enum(['unicode-steganography', 'whitespace', 'homoglyph'])
          .default('unicode-steganography'),
        includeTimestamp: z.boolean().default(true),
        includeUserId: z.boolean().default(true),
      })
      .prefault({}),
  })
  .prefault({});

export type DlpConfig = z.infer<typeof DlpConfigSchema>;

// Security configuration
export const SecurityConfigSchema = z.object({
  rbac: RbacConfigSchema,
  encryption: EncryptionConfigSchema,
  sandbox: SandboxConfigSchema,
  rateLimiting: RateLimitingConfigSchema,
  inputValidation: InputValidationConfigSchema,
  promptGuard: PromptGuardConfigSchema,
  responseGuard: ResponseGuardConfigSchema,
  llmJudge: LLMJudgeConfigSchema,
  /** Top-level kill switch for sub-agent delegation. When false, no personality can enable sub-agents. */
  allowSubAgents: z.boolean().default(false),
  /** Allow sub-agents with type='binary' to spawn child processes. Off by default. */
  allowBinaryAgents: z.boolean().default(false),
  /** Allow A2A (Agent-to-Agent) networking. Sub-item of delegation — requires allowSubAgents to be effective for external peers. */
  allowA2A: z.boolean().default(false),
  /** Allow Agent Swarms — multi-agent orchestration. Sub-item of delegation — requires allowSubAgents to be effective. */
  allowSwarms: z.boolean().default(false),
  /** Allow lifecycle extension hooks. */
  allowExtensions: z.boolean().default(false),
  /** Allow sandboxed code execution. Enabled by default since execution is sandboxed. */
  allowExecution: z.boolean().default(true),
  /** Allow proactive assistance triggers and suggestions. */
  allowProactive: z.boolean().default(false),
  /** Allow workflow orchestration (DAG builder, run history, workflow page). Disabled by default. */
  allowWorkflows: z.boolean().default(false),
  /** Allow A/B experiments. Must be explicitly enabled after initialization. */
  allowExperiments: z.boolean().default(false),
  /** Allow Storybook component development environment in dashboard. */
  allowStorybook: z.boolean().default(false),
  /** Allow multimodal I/O (vision, STT, TTS, image generation). */
  allowMultimodal: z.boolean().default(false),
  /** Allow desktop control capabilities (screen capture, keyboard/mouse). Off by default — prominent warning in UI. */
  allowDesktopControl: z.boolean().default(false),
  /** Allow camera capture. Sub-item of desktop control — only effective when allowDesktopControl is true. */
  allowCamera: z.boolean().default(false),
  /** Allow real-time video streaming (AGNOS remote, local camera, local screen). Sub-item of desktop control. Off by default. */
  allowVideoStreaming: z.boolean().default(false),
  /** Allow network evaluation and protection tools (SSH automation, topology, CVE lookup, PCAP). Off by default. */
  allowNetworkTools: z.boolean().default(false),
  /** Allow NetBox write operations (create/update/delete). Sub-item of network tools — only effective when allowNetworkTools is true. */
  allowNetBoxWrite: z.boolean().default(false),
  /** Allow Twingate zero-trust remote access and private MCP proxy. Off by default. */
  allowTwingate: z.boolean().default(false),
  /** Allow organizational intent documents (goals, signals, hard boundaries, trade-off profiles). */
  allowOrgIntent: z.boolean().default(false),
  /** Allow the Intent tab under Organization. Controls tab visibility. */
  allowIntent: z.boolean().default(false),
  /** Allow full field-level intent document editor in dashboard (developer/testing mode). */
  allowIntentEditor: z.boolean().default(false),
  /** Allow personality access to organization knowledge base content. */
  allowKnowledgeBase: z.boolean().default(false),
  /** Allow the code editor in the dashboard sidebar. Disabled by default. */
  allowCodeEditor: z.boolean().default(false),
  /** Replace the standard editor with the advanced three-panel workspace. */
  allowAdvancedEditor: z.boolean().default(false),
  /** Allow training dataset export (conversations → JSONL/text for LLM fine-tuning). Off by default. */
  allowTrainingExport: z.boolean().default(false),
  /** Allow agent evaluation harness (scenarios, suites, eval runs). Off by default. */
  allowAgentEval: z.boolean().default(false),
  /** Allow agents to generate and register tools at runtime. Off by default. */
  allowDynamicTools: z.boolean().default(false),
  /** Require dynamically-created tools to run inside a sandbox. Defaults true; only applies when allowDynamicTools is true. */
  sandboxDynamicTools: z.boolean().default(true),
  /** Enable ML-based anomaly detection for agent behavior, API calls, and security events. Off by default. */
  allowAnomalyDetection: z.boolean().default(false),
  /** Enable gVisor (runsc) kernel-level isolation for sandboxed execution. Off by default; requires gVisor on host. */
  sandboxGvisor: z.boolean().default(false),
  /** Enable WebAssembly-based isolation for code execution. Off by default. */
  sandboxWasm: z.boolean().default(false),
  /** Enable outbound credential injection at sandbox proxy boundary. Off by default. */
  sandboxCredentialProxy: z.boolean().default(false),
  /** Enable Firecracker microVM isolation for sandboxed execution. Off by default; requires KVM and Firecracker on host. */
  sandboxFirecracker: z.boolean().default(false),
  /** Allow simulation engine dashboard (tick driver, mood, spatial, relationships). Off by default. */
  allowSimulation: z.boolean().default(false),
  /** Allow git clone/pull from a URL during community skill sync. Off by default. */
  allowCommunityGitFetch: z.boolean().default(false),
  /** Default git URL for community skills repo when git fetch is enabled. */
  communityGitUrl: z.string().optional(),
  /** Local filesystem path where community skills repo is cloned/checked out. */
  communityRepoPath: z.string().default('./community-repo'),
  /** Directory from which to load external integration plugins at startup. */
  integrationPluginDir: z.string().optional(),
  /**
   * When true, the response guard checks for n-gram overlap between AI responses
   * and system prompt contents. Leaks are redacted and audit-logged regardless of
   * responseGuard.mode. Per-personality override available via body.strictSystemPromptConfidentiality.
   */
  strictSystemPromptConfidentiality: z.boolean().default(false),
  /** Rate-aware abuse detection — tracks adversarial retry, topic pivoting, and tool anomaly patterns. */
  abuseDetection: z
    .object({
      enabled: z.boolean().default(true),
      /**
       * Minimum topic-overlap ratio between consecutive user messages to flag as topic-pivot.
       * High values (close to 1) mean almost identical topics are required. Low values flag more pivots.
       * Default 0.15 (≤15% overlap → topic changed).
       */
      topicPivotThreshold: z.number().min(0).max(1).default(0.15),
      /**
       * Number of consecutive blocked-message retries within a session before triggering cool-down.
       */
      blockedRetryLimit: z.number().int().positive().default(3),
      /**
       * Cool-down duration in milliseconds after abuse pattern detected. Default 5 minutes.
       */
      coolDownMs: z.number().int().positive().default(300_000),
      /**
       * Session TTL for abuse tracking records in milliseconds. Records older than this are evicted.
       * Default 30 minutes.
       */
      sessionTtlMs: z.number().int().positive().default(1_800_000),
    })
    .prefault({}),
  /** Output-side content policy enforcement: PII redaction, topic restrictions, toxicity, block lists, grounding. */
  contentGuardrails: ContentGuardrailConfigSchema.prefault({}),
  /** Extensible guardrail filter pipeline (Phase 143). */
  guardrailPipeline: GuardrailPipelineConfigSchema.prefault({}),
  /** Data Loss Prevention: content classification, egress scanning, retention, watermarking. */
  dlp: DlpConfigSchema,
  /** Sandbox artifact scanning & externalization gate policy (Phase 116). */
  sandboxArtifactScanning: ExternalizationPolicySchema.prefault({}),
  secretBackend: z.enum(['auto', 'keyring', 'env', 'file', 'vault']).default('auto'),
  vault: z
    .object({
      /** Base URL of the OpenBao / Vault server */
      address: z.string().default('http://127.0.0.1:8200'),
      /** KV v2 mount path */
      mount: z.string().default('secret'),
      /** Optional namespace (Vault Enterprise / OpenBao) */
      namespace: z.string().optional(),
      /** Env-var name holding the AppRole role_id */
      roleIdEnv: EnvVarRefSchema.default('VAULT_ROLE_ID'),
      /** Env-var name holding the AppRole secret_id */
      secretIdEnv: EnvVarRefSchema.default('VAULT_SECRET_ID'),
      /** Env-var name holding a static token (overrides AppRole when set) */
      tokenEnv: EnvVarRefSchema.optional(),
      /** Fall back to env/file backend when Vault is unreachable */
      fallback: z.boolean().default(true),
    })
    .prefault({}),
  rotation: z
    .object({
      enabled: z.boolean().default(false),
      checkIntervalMs: z.number().int().positive().max(86400000).default(3600000),
      warningDaysBeforeExpiry: z.number().int().positive().max(90).default(7),
      tokenRotationIntervalDays: z.number().int().positive().max(365).default(30),
      signingKeyRotationIntervalDays: z.number().int().positive().max(365).default(90),
    })
    .prefault({}),
  /** Confidential Computing / TEE configuration for AI provider attestation. */
  tee: TeeConfigSchema,
  /** Constitutional AI — self-critique and revision loop for alignment. */
  constitutional: ConstitutionalConfigSchema,
  /** IP reputation scoring — automated blocklisting based on violation history. */
  ipReputation: z
    .object({
      enabled: z.boolean().default(false),
      autoBlockThreshold: z.number().int().min(1).max(100).default(80),
      scoreDecayHalfLifeMs: z.number().int().positive().default(3600000),
      blockDurationMs: z.number().int().positive().default(86400000),
      maxCacheSize: z.number().int().positive().default(10000),
    })
    .prefault({}),
  /** Distributed low-rate attack detection — detects coordinated slow attacks across many IPs. */
  lowRateDetection: z
    .object({
      enabled: z.boolean().default(false),
      windowMs: z.number().int().positive().default(300000),
      uniqueIpThreshold: z.number().int().positive().default(50),
      baselineMultiplier: z.number().positive().default(3),
      autoBlockParticipants: z.boolean().default(false),
      reputationPenalty: z.number().int().min(0).max(100).default(15),
    })
    .prefault({}),
  /** Request fingerprinting — bot detection via header ordering, behavioral heuristics, and timing analysis. */
  requestFingerprinting: z
    .object({
      enabled: z.boolean().default(false),
      headerFingerprint: z.boolean().default(true),
      behavioralHeuristics: z.boolean().default(true),
      botScoreThreshold: z.number().int().min(0).max(100).default(70),
      suspiciousScoreThreshold: z.number().int().min(0).max(100).default(30),
      reputationPenaltyBot: z.number().int().min(0).max(100).default(15),
      reputationPenaltySuspicious: z.number().int().min(0).max(100).default(5),
    })
    .refine((data) => data.suspiciousScoreThreshold < data.botScoreThreshold, {
      message: 'suspiciousScoreThreshold must be less than botScoreThreshold',
    })
    .prefault({}),
});

export type SecurityConfig = z.infer<typeof SecurityConfigSchema>;

export type IpReputationConfig = SecurityConfig['ipReputation'];

export type LowRateDetectionConfig = SecurityConfig['lowRateDetection'];

export type RequestFingerprintConfig = SecurityConfig['requestFingerprinting'];

// Audit config sub-schema
const AuditConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    chainVerification: z.enum(['hourly', 'daily', 'never']).default('hourly'),
    signingKeyEnv: EnvVarRefSchema.default('SECUREYEOMAN_SIGNING_KEY'),
    retentionDays: z.number().int().min(1).default(90),
    maxEntries: z.number().int().min(1000).default(1_000_000),
  })
  .prefault({});

// Logging configuration
export const LoggingConfigSchema = z.object({
  level: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
  format: z.enum(['json', 'pretty']).default('json'),

  output: z
    .array(
      z.discriminatedUnion('type', [
        z.object({
          type: z.literal('file'),
          path: SafePathSchema,
          rotation: z.enum(['hourly', 'daily', 'weekly']).default('daily'),
          retention: z
            .string()
            .regex(/^\d+[dhw]$/)
            .default('30d'),
          maxSize: z
            .string()
            .regex(/^\d+[KMG]B$/)
            .optional(),
        }),
        z.object({
          type: z.literal('stdout'),
          format: z.enum(['json', 'pretty']).default('pretty'),
        }),
      ])
    )
    // prefault(): parsed, so every config gets its own object
    .prefault([{ type: 'stdout', format: 'pretty' }]),

  audit: AuditConfigSchema,
});

export type LoggingConfig = z.infer<typeof LoggingConfigSchema>;

// Metrics sub-schemas
const PrometheusConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    port: z.number().int().min(1024).max(65535).default(9090),
    path: z.string().default('/metrics'),
  })
  .prefault({});

const MetricsWebsocketConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    port: z.number().int().min(1024).max(65535).default(18790),
    updateIntervalMs: z.number().int().positive().max(60000).default(1000),
  })
  .prefault({});

const MetricsExportConfigSchema = z
  .object({
    prometheus: PrometheusConfigSchema,
    websocket: MetricsWebsocketConfigSchema,
  })
  .prefault({});

const MetricsRetentionConfigSchema = z
  .object({
    rawDataHours: z.number().int().positive().max(168).default(24), // Max 1 week
    aggregatedDataDays: z.number().int().positive().max(365).default(30),
  })
  .prefault({});

// SIEM configuration (Phase 139)
const SiemConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    provider: z.enum(['splunk', 'elastic', 'azure-sentinel', 'cloudwatch']).optional(),
    endpoint: z.string().optional(),
    /** Auth token (HEC token for Splunk, API key for Elastic, bearer for Azure) */
    token: z.string().optional(),
    /** Index / log group / stream name */
    index: z.string().optional(),
    /** Additional provider-specific fields */
    region: z.string().optional(),
    logGroupName: z.string().optional(),
    logStreamName: z.string().optional(),
    ruleId: z.string().optional(),
    streamName: z.string().optional(),
    username: z.string().optional(),
    password: z.string().optional(),
    batchSize: z.number().int().positive().max(500).default(50),
    flushIntervalMs: z.number().int().positive().max(60_000).default(5_000),
  })
  .prefault({});
export type SiemConfig = z.infer<typeof SiemConfigSchema>;

// OTel extended configuration (Phase 139)
const OtelConfigSchema = z
  .object({
    samplingRate: z.number().min(0).max(1).default(1.0),
  })
  .prefault({});
export type OtelConfig = z.infer<typeof OtelConfigSchema>;

// Metrics configuration
export const MetricsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  export: MetricsExportConfigSchema,
  retention: MetricsRetentionConfigSchema,
  siem: SiemConfigSchema,
  otel: OtelConfigSchema,
});

export type MetricsConfig = z.infer<typeof MetricsConfigSchema>;

// Gateway sub-schemas
const TlsConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    certPath: SafePathSchema.optional(),
    keyPath: SafePathSchema.optional(),
    caPath: SafePathSchema.optional(),
    /** Auto-generate a self-signed dev cert when no certPath/keyPath are provided */
    autoGenerate: z.boolean().default(false),
    /** Domain for TLS certificate (e.g. used by ACME / auto-generation) */
    domain: z.string().optional(),
  })
  .prefault({});

const CorsConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    origins: z.array(z.string()).default(['http://localhost:3000']),
  })
  .prefault({});

const AuthConfigSchema = z
  .object({
    tokenSecret: EnvVarRefSchema.default('SECUREYEOMAN_TOKEN_SECRET'),
    tokenExpirySeconds: z.number().int().positive().max(86400).default(3600),
    refreshTokenExpirySeconds: z.number().int().positive().max(604800).default(86400),
    adminPasswordEnv: EnvVarRefSchema.default('SECUREYEOMAN_ADMIN_PASSWORD'),
  })
  .prefault({});

// Connection-level protection — defends against Slowloris, SYN floods, and
// connection exhaustion even when the user is not behind a reverse proxy.
const ConnectionLimitsSchema = z
  .object({
    /** Maximum concurrent connections per IP address. 0 = unlimited. */
    maxConnectionsPerIp: z.number().int().min(0).default(50),
    /** Maximum total concurrent connections across all IPs. 0 = unlimited. */
    maxTotalConnections: z.number().int().min(0).default(1000),
    /** Time (ms) allowed for a client to send complete HTTP headers. Kills Slowloris. */
    headersTimeoutMs: z.number().int().min(1000).max(300000).default(10000),
    /** Time (ms) allowed for reading the full request body. */
    requestTimeoutMs: z.number().int().min(1000).max(600000).default(30000),
    /** Keep-alive timeout (ms). Idle connections are closed after this. */
    keepAliveTimeoutMs: z.number().int().min(1000).max(600000).default(60000),
    /** Max requests per keep-alive connection. Prevents connection hoarding. 0 = unlimited. */
    maxRequestsPerSocket: z.number().int().min(0).default(1000),
    /** New connections per IP per second. Exceeding triggers immediate RST. 0 = unlimited. */
    connectionRatePerIpPerSec: z.number().int().min(0).default(20),
  })
  .prefault({});

export type ConnectionLimitsConfig = z.infer<typeof ConnectionLimitsSchema>;

// Body size limits per route category
export const BodyLimitsSchema = z
  .object({
    /** Default max body size in bytes (1 MB). */
    defaultBytes: z.number().int().positive().default(1_048_576),
    /** Max body size for auth endpoints in bytes (16 KB). */
    authBytes: z.number().int().positive().default(16_384),
    /** Max body size for file upload endpoints in bytes (10 MB). */
    uploadBytes: z.number().int().positive().default(10_485_760),
    /** Max body size for chat/inline-complete endpoints in bytes (512 KB). */
    chatBytes: z.number().int().positive().default(524_288),
  })
  .prefault({});

export type BodyLimitsConfig = z.infer<typeof BodyLimitsSchema>;

// Gateway/API configuration
export const GatewayConfigSchema = z.object({
  host: z.string().default('127.0.0.1'),
  port: z.number().int().min(1024).max(65535).default(18789),
  tls: TlsConfigSchema,
  cors: CorsConfigSchema,
  auth: AuthConfigSchema,
  /** Maximum simultaneous WebSocket connections. Oldest idle client is evicted when exceeded. */
  maxWsClients: z.number().int().min(1).default(100),
  /**
   * Allow access from non-local (public/routable) IP addresses.
   * Disabled by default — the gateway only accepts connections from RFC 1918
   * private ranges and loopback. Enable when TLS is active and the gateway is
   * reachable via a proper hostname/cert (e.g. enterprise wildcard cert).
   */
  allowRemoteAccess: z.boolean().default(false),
  /** Public-facing URL for OAuth redirects and external links (e.g. https://my.domain.com). */
  externalUrl: z.string().optional(),
  /** OAuth redirect base URL when it differs from externalUrl (e.g. Vite dev proxy at port 3000). */
  oauthRedirectBaseUrl: z.string().optional(),
  /** Path to pre-built dashboard dist directory. Auto-discovered if not set. */
  dashboardDist: z.string().optional(),
  /** Connection-level protection (Slowloris, SYN flood, connection exhaustion). */
  connectionLimits: ConnectionLimitsSchema,
  /** Per-route request body size limits. */
  bodyLimits: BodyLimitsSchema,
  /** Backpressure / connection-draining configuration. */
  backpressure: z
    .object({
      enabled: z.boolean().default(true),
      drainPeriodMs: z.number().int().positive().default(30000),
    })
    .prefault({}),
});

export type GatewayConfig = z.infer<typeof GatewayConfigSchema>;
export type BackpressureConfig = GatewayConfig['backpressure'];

// Fallback model configuration (used when primary provider hits rate limits or is unavailable)
export const FallbackModelConfigSchema = z.object({
  provider: z.enum([
    'anthropic',
    'openai',
    'gemini',
    'ollama',
    'opencode',
    'lmstudio',
    'localai',
    'deepseek',
    'mistral',
    'grok',
    'letta',
    'groq',
    'openrouter',
    'agnos',
    'hoosh',
  ]),
  model: z.string(),
  apiKeyEnv: EnvVarRefSchema,
  baseUrl: z.string().url().optional(),
  maxTokens: z.number().int().positive().max(200000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  requestTimeoutMs: z.number().int().positive().max(300000).optional(),
  /** TEE requirement for this fallback. Inherits from primary if not set. */
  confidentialCompute: z.enum(['off', 'optional', 'required']).optional(),
});

export type FallbackModelConfig = z.infer<typeof FallbackModelConfigSchema>;

// Response cache configuration (ADR 101)
export const ResponseCacheConfigSchema = z
  .object({
    /** Enable in-memory LLM response caching. On by default — saves tokens on repeated/heartbeat queries. */
    enabled: z.boolean().default(true),
    /** Time-to-live for cached responses in milliseconds. Default: 5 minutes. */
    ttlMs: z.number().int().positive().max(86_400_000).default(300_000),
    /** Maximum number of cached entries before oldest is evicted. */
    maxEntries: z.number().int().positive().max(10_000).default(1000),
  })
  .prefault({});

export type ResponseCacheConfig = z.infer<typeof ResponseCacheConfigSchema>;

// Model/AI configuration
export const ModelConfigSchema = z.object({
  provider: z
    .enum([
      'anthropic',
      'openai',
      'gemini',
      'ollama',
      'opencode',
      'lmstudio',
      'localai',
      'deepseek',
      'mistral',
      'grok',
      'letta',
      'groq',
      'openrouter',
      'agnos',
      'hoosh',
    ])
    .default('anthropic'),
  model: z.string().default('claude-sonnet-4-6'),
  apiKeyEnv: EnvVarRefSchema.default('ANTHROPIC_API_KEY'),
  baseUrl: z.string().url().optional(),

  // Request limits
  maxTokens: z.number().int().positive().max(200000).default(16384),
  temperature: z.number().min(0).max(2).default(0.7),

  // Rate limiting for API calls
  maxRequestsPerMinute: z.number().int().positive().max(1000).default(60),
  maxTokensPerDay: z.number().int().positive().optional(),

  // Timeout
  requestTimeoutMs: z.number().int().positive().max(300000).default(120000),

  // Retry configuration
  maxRetries: z.number().int().min(0).max(10).default(3),
  retryDelayMs: z.number().int().positive().default(1000),

  // Fallback models for rate limit / provider unavailability
  fallbacks: z.array(FallbackModelConfigSchema).max(5).default([]),

  // Response caching (ADR 101)
  responseCache: ResponseCacheConfigSchema,

  // Local-first routing — try local providers before cloud (ADR 148)
  localFirst: z.boolean().default(false),

  /** Require TEE-verified providers for AI requests. Overrides security.tee.providerLevel for this model config. */
  confidentialCompute: z.enum(['off', 'optional', 'required']).default('off'),

  /** Draft model for speculative decoding (scaffold — actual speculation deferred to Phase 132-B). */
  draftModel: z.string().optional(),

  /** Use WebSocket transport for supported providers (currently OpenAI only).
   *  Persistent connections with incremental turn submission — ~40% faster for tool-heavy workloads. */
  useWebSocket: z.boolean().default(false),
});

export type ModelConfig = z.infer<typeof ModelConfigSchema>;

// Storage backend configuration (Phase 22 — single binary / SQLite tier 2)
export const StorageBackendConfigSchema = z
  .object({
    backend: z.enum(['pg', 'sqlite', 'auto']).default('auto'),
    sqlite: z.object({ path: z.string().default('~/.secureyeoman/data.db') }).prefault({}),
  })
  .prefault({});

export type StorageBackendConfig = z.infer<typeof StorageBackendConfigSchema>;

// Licensing configuration
export const LicensingConfigSchema = z
  .object({
    /** Env-var name holding the license key. */
    licenseKeyEnv: EnvVarRefSchema.default('SECUREYEOMAN_LICENSE_KEY'),
    /** Enable license enforcement. When false (default), all features are available. */
    enforcement: z.boolean().default(false),
    /**
     * Grace period in days from first install before license enforcement auto-enables.
     * During the grace period, all features are available regardless of the enforcement flag.
     * Set to 0 to disable the grace period (enforcement follows the `enforcement` flag immediately).
     * Default: 30 days.
     */
    gracePeriodDays: z.number().int().min(0).max(365).default(30),
  })
  .prefault({});

export type LicensingConfig = z.infer<typeof LicensingConfigSchema>;

// Intent config
export const IntentFileConfigSchema = z
  .object({
    /** Path to an orgIntent.yaml/json for file-based bootstrap */
    filePath: z.string().optional(),
    /** How often (ms) to refresh signal values from data sources. Default: 5 min. */
    signalRefreshIntervalMs: z.number().int().positive().default(300_000),
    /** OPA server address for governance policy evaluation. */
    opaAddr: z.string().optional(),
  })
  .prefault({});

export type IntentFileConfig = z.infer<typeof IntentFileConfigSchema>;

// Notifications configuration
export const NotificationsConfigSchema = z
  .object({
    retentionDays: z.number().int().min(1).default(30),
  })
  .prefault({});

export type NotificationsConfig = z.infer<typeof NotificationsConfigSchema>;

// ── Advanced Training Config (Phase 131) ──────────────────────────────
export const AdvancedTrainingConfigSchema = z
  .object({
    /** Default Docker image for SFT training. */
    defaultImage: z.string().default('ghcr.io/secureyeoman/unsloth-trainer:latest'),
    /** Docker image for DPO training. */
    dpoImage: z.string().default('ghcr.io/secureyeoman/dpo-trainer:latest'),
    /** Docker image for RLHF training. */
    rlhfImage: z.string().default('ghcr.io/secureyeoman/rlhf-trainer:latest'),
    /** Maximum concurrent training jobs. */
    maxConcurrentJobs: z.number().int().positive().max(20).default(3),
    /** Days to retain checkpoint artifacts before cleanup. */
    checkpointRetentionDays: z.number().int().positive().max(365).default(30),
    /** Hyperparameter search defaults. */
    hyperparamSearch: z
      .object({
        maxTrials: z.number().int().positive().max(100).default(10),
        defaultMetric: z.string().default('eval_loss'),
      })
      .prefault({}),
  })
  .prefault({});

export type AdvancedTrainingConfig = z.infer<typeof AdvancedTrainingConfigSchema>;

// ── Inference Optimization Config (Phase 132) ─────────────────────────
export const SemanticCacheConfigSchema = z
  .object({
    /** Enable vector-backed semantic response cache. */
    enabled: z.boolean().default(false),
    /** Cosine similarity threshold for cache hits (0-1). */
    similarityThreshold: z.number().min(0).max(1).default(0.95),
    /** TTL for cached entries in milliseconds. Default 1 hour. */
    ttlMs: z.number().int().positive().max(86_400_000).default(3_600_000),
    /** Maximum number of cached entries. */
    maxEntries: z.number().int().positive().max(100_000).default(10_000),
    /** Embedding model for query vectorization. */
    embeddingModel: z.string().default('all-MiniLM-L6-v2'),
  })
  .prefault({});

export type SemanticCacheConfig = z.infer<typeof SemanticCacheConfigSchema>;

export const BatchInferenceConfigSchema = z
  .object({
    /** Enable batch inference endpoint. */
    enabled: z.boolean().default(false),
    /** Maximum concurrent prompts per batch. */
    maxConcurrency: z.number().int().positive().max(50).default(5),
    /** Maximum prompts per batch job. */
    maxPromptsPerBatch: z.number().int().positive().max(10_000).default(1_000),
    /** Timeout per individual prompt in milliseconds. */
    timeoutMs: z.number().int().positive().max(600_000).default(120_000),
  })
  .prefault({});

export type BatchInferenceConfig = z.infer<typeof BatchInferenceConfigSchema>;

export const InferenceOptimizationConfigSchema = z
  .object({
    semanticCache: SemanticCacheConfigSchema,
    batchInference: BatchInferenceConfigSchema,
    /** Enable KV cache warming on personality activation. */
    kvCacheWarming: z
      .object({
        enabled: z.boolean().default(false),
        keepAlive: z.string().default('30m'),
      })
      .prefault({}),
    /** Speculative decoding scaffold (actual implementation deferred). */
    speculativeDecoding: z
      .object({
        enabled: z.boolean().default(false),
      })
      .prefault({}),
  })
  .prefault({});

export type InferenceOptimizationConfig = z.infer<typeof InferenceOptimizationConfigSchema>;

// ── Continual Learning Config (Phase 133) ─────────────────────────────
export const ContinualLearningConfigSchema = z
  .object({
    /** Dataset refresh configuration. */
    datasetRefresh: z
      .object({
        enabled: z.boolean().default(false),
        /** Default cron schedule for refresh jobs. */
        defaultCron: z.string().default('0 2 * * *'),
      })
      .prefault({}),
    /** Drift detection configuration. */
    driftDetection: z
      .object({
        enabled: z.boolean().default(false),
        /** Check interval in milliseconds. Default 1 hour. */
        checkIntervalMs: z.number().int().positive().max(86_400_000).default(3_600_000),
        /** Default z-score threshold for drift alerts. */
        defaultThreshold: z.number().min(0).max(1).default(0.15),
      })
      .prefault({}),
    /** Online update configuration. */
    onlineUpdates: z
      .object({
        enabled: z.boolean().default(false),
        /** Default gradient accumulation steps. */
        gradientAccumulationSteps: z.number().int().positive().max(64).default(4),
        /** Default replay buffer size. */
        replayBufferSize: z.number().int().positive().max(10_000).default(100),
        /** Docker image for online LoRA updates. */
        image: z.string().default('ghcr.io/secureyeoman/online-trainer:latest'),
      })
      .prefault({}),
  })
  .prefault({});

export type ContinualLearningConfig = z.infer<typeof ContinualLearningConfigSchema>;

// ── Agent Eval Config (Phase 135) ─────────────────────────────────────
import { AgentEvalConfigSchema } from './agent-eval.js';
export { AgentEvalConfigSchema };
export type { AgentEvalConfig } from './agent-eval.js';

// ── Domain-specific config groups ─────────────────────────────────────
// Allows targeted validation of a single domain without parsing all 27 fields.

// ─── Backup Replication Config (Phase 137 — HA) ──────────────────────
export const BackupReplicationConfigSchema = z
  .object({
    /** Enable automated backup shipping to remote storage. */
    enabled: z.boolean().default(false),
    /** Remote storage provider. */
    provider: z.enum(['s3', 'azure', 'gcs', 'local']).default('local'),
    /** S3-compatible endpoint URL (for S3, MinIO, etc.). */
    endpoint: z.string().default(''),
    /** Bucket/container name. */
    bucket: z.string().default(''),
    /** Key prefix for backups within the bucket. */
    prefix: z.string().default('secureyeoman-backups/'),
    /** Env var name for access key / credentials. */
    accessKeyEnv: z.string().default('BACKUP_ACCESS_KEY'),
    /** Env var name for secret key. */
    secretKeyEnv: z.string().default('BACKUP_SECRET_KEY'),
    /** AWS region (for S3). */
    region: z.string().default(''),
    /** Cron schedule for automated backups. Default: daily at 2 AM. */
    schedule: z.string().default('0 2 * * *'),
    /** Number of remote backups to retain. Default 30. */
    retentionCount: z.number().int().min(1).default(30),
  })
  .prefault({});

export type BackupReplicationConfig = z.infer<typeof BackupReplicationConfigSchema>;

/** Infrastructure: version, core, storage, licensing, backupReplication */
export const InfraConfigSchema = z.object({
  version: z.string().default('1.0'),
  core: CoreConfigSchema.prefault({}),
  storage: StorageBackendConfigSchema,
  licensing: LicensingConfigSchema,
  backupReplication: BackupReplicationConfigSchema,
});
export type InfraConfig = z.infer<typeof InfraConfigSchema>;

/** Security domain: security, gateway (auth lives here), policyAsCode */
export const SecurityDomainConfigSchema = z.object({
  security: SecurityConfigSchema.prefault({}),
  gateway: GatewayConfigSchema.prefault({}),
  /** Policy-as-Code: Git-backed OPA/CEL bundles with PR-based review. */
  policyAsCode: PolicyAsCodeConfigSchema,
  /** Infrastructure-as-Code: Git-backed IaC template management with validation. */
  iac: IacConfigSchema,
  /** Chaos Engineering: Fault injection for workflow resilience testing. */
  chaos: ChaosEngineeringConfigSchema,
});
export type SecurityDomainConfig = z.infer<typeof SecurityDomainConfigSchema>;

/** AI/Model domain: model config + delegation */
export const AIDomainConfigSchema = z.object({
  model: ModelConfigSchema.prefault({}),
  delegation: DelegationConfigSchema,
});
export type AIDomainConfig = z.infer<typeof AIDomainConfigSchema>;

/** Personality domain: soul, spirit, brain, body, comms, heartbeat */
export const PersonalityDomainConfigSchema = z.object({
  soul: SoulConfigSchema,
  spirit: SpiritConfigSchema,
  brain: BrainConfigSchema,
  body: BodyConfigSchema,
  comms: CommsConfigSchema,
  heartbeat: HeartbeatConfigSchema,
});
export type PersonalityDomainConfig = z.infer<typeof PersonalityDomainConfigSchema>;

// ── Training Pipeline Config ──────────────────────────────────────────
export const TrainingPipelineConfigSchema = z
  .object({
    /** Enable the ML training pipeline (distillation, fine-tuning, evaluation, etc.). Default: true for backward compat. */
    enabled: z.boolean().default(true),
    /** Pre-training from scratch configuration. */
    pretraining: PretrainingConfigSchema,
  })
  .prefault({});
export type TrainingPipelineConfig = z.infer<typeof TrainingPipelineConfigSchema>;

// ── Conversation Analytics Config ─────────────────────────────────────
export const ConversationAnalyticsConfigSchema = z
  .object({
    /** Enable conversation analytics (sentiment, summarization, entity extraction, engagement). Default: true for backward compat. */
    enabled: z.boolean().default(true),
  })
  .prefault({});
export type ConversationAnalyticsConfig = z.infer<typeof ConversationAnalyticsConfigSchema>;

/** Operations domain: logging, metrics, notifications, intent, agentEval, training, analytics */
export const OpsDomainConfigSchema = z.object({
  logging: LoggingConfigSchema.prefault({}),
  metrics: MetricsConfigSchema.prefault({}),
  notifications: NotificationsConfigSchema,
  intent: IntentFileConfigSchema,
  agentEval: AgentEvalConfigSchema,
  /** Agent replay & debugging: execution trace recording and replay. */
  agentReplay: AgentReplayConfigSchema,
  training: TrainingPipelineConfigSchema,
  analytics: ConversationAnalyticsConfigSchema,
  /** Federated Learning: Multi-instance model improvement with differential privacy. */
  federatedLearning: FederatedLearningConfigSchema,
});
export type OpsDomainConfig = z.infer<typeof OpsDomainConfigSchema>;

/** Extensions domain: mcp, extensions, execution, a2a, proactive, multimodal, conversation, externalBrain */
export const ExtensionsDomainConfigSchema = z.object({
  mcp: McpConfigSchema,
  conversation: ConversationConfigSchema,
  externalBrain: ExternalBrainConfigSchema,
  extensions: ExtensionConfigSchema,
  execution: ExecutionConfigSchema,
  a2a: A2AConfigSchema,
  proactive: ProactiveConfigSchema,
  multimodal: MultimodalConfigSchema,
});
export type ExtensionsDomainConfig = z.infer<typeof ExtensionsDomainConfigSchema>;

// Complete configuration schema (composed from domain groups)
export const ConfigSchema = InfraConfigSchema.extend(SecurityDomainConfigSchema.shape)
  .extend(AIDomainConfigSchema.shape)
  .extend(PersonalityDomainConfigSchema.shape)
  .extend(OpsDomainConfigSchema.shape)
  .extend(ExtensionsDomainConfigSchema.shape);

export type Config = z.infer<typeof ConfigSchema>;

// Partial config for merging (all fields optional; absent sections stay absent,
// so merging a partial never overwrites another source with defaults)
export const PartialConfigSchema = deepPartial(ConfigSchema);
export type PartialConfig = z.infer<typeof PartialConfigSchema>;

/**
 * Validate a single config domain without parsing the full schema.
 * Useful for hot-reload or targeted validation of a specific section.
 */
export const CONFIG_DOMAIN_SCHEMAS = {
  infra: InfraConfigSchema,
  security: SecurityDomainConfigSchema,
  ai: AIDomainConfigSchema,
  personality: PersonalityDomainConfigSchema,
  ops: OpsDomainConfigSchema,
  extensions: ExtensionsDomainConfigSchema,
} as const;

export type ConfigDomain = keyof typeof CONFIG_DOMAIN_SCHEMAS;
