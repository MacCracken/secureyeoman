/**
 * SecurityModule — owns keyring, secrets, TLS, rotation, RBAC, validator,
 * rateLimiter, SSO, ATHI, SRA, scanning, and autonomy audit fields.
 *
 * Extracted from SecureYeoman Steps 2.5–2.13, 4, 5.55, 5.6, 5.85, 6e.3, 6e.4.
 *
 * Multi-phase init:
 *   1. initEarly()  — keyring, secrets, TLS (before DB)
 *   2. initCore()   — storages + RBAC/validator/rateLimiter (after DB migrations)
 *   3. initPostAuth() — rotation, SSO (after audit+auth ready)
 *   4. initLate()   — externalizationGate, athiManager, sraManager
 */

import { type ModuleContext } from './types.js';
import type { SecureLogger } from '../logging/logger.js';
import type { Config } from '@secureyeoman/shared';
import type { PoolClient } from 'pg';
import { initializeKeyring, getSecret } from '../config/loader.js';
import {
  createAutoSecret,
  dataSecretName,
  loadAutoSecret,
  retireAutoSecret,
  saveAutoSecret,
} from '../security/auto-secret-store.js';
import { setDataSecret } from '../security/token-encryption.js';
import type { KeyringManager } from '../security/keyring/manager.js';
import { SecretsManager, type SecretsManagerConfig } from '../security/secrets-manager.js';
import { TlsManager } from '../security/tls-manager.js';
import { SecretRotationManager } from '../security/rotation/manager.js';
import { RotationStorage } from '../security/rotation/rotation-storage.js';
import type { SecretMetadata } from '../security/rotation/types.js';
import { RBACStorage } from '../security/rbac-storage.js';
import { initializeRBAC, type RBAC } from '../security/rbac.js';
import { createValidator, type InputValidator } from '../security/input-validator.js';
import { createRateLimiter, type RateLimiterLike } from '../security/rate-limiter.js';
import { SsoStorage } from '../security/sso-storage.js';
import { SsoManager } from '../security/sso-manager.js';
import { AthiStorage } from '../security/athi-storage.js';
import { AthiManager } from '../security/athi-manager.js';
import { SraStorage } from '../security/sra-storage.js';
import { SraManager } from '../security/sra-manager.js';
import { AutonomyAuditStorage, AutonomyAuditManager } from '../security/autonomy-audit.js';
import {
  CodeScanner,
  SecretsScanner,
  DataScanner,
  ScannerPipeline,
  ExternalizationGate,
  QuarantineStorage,
  ScanHistoryStore,
} from '../sandbox/scanning/index.js';
import { ClassificationEngine } from '../security/dlp/classification-engine.js';
import { ClassificationStore } from '../security/dlp/classification-store.js';
import { DlpPolicyStore } from '../security/dlp/dlp-policy-store.js';
import { EgressStore } from '../security/dlp/egress-store.js';
import { DlpScanner } from '../security/dlp/dlp-scanner.js';
import { DlpManager } from '../security/dlp/dlp-manager.js';
import { WatermarkEngine } from '../security/dlp/watermark-engine.js';
import { WatermarkStore } from '../security/dlp/watermark-store.js';
import { RetentionStore } from '../security/dlp/retention-store.js';
import { RetentionManager } from '../security/dlp/retention-manager.js';
import { getPool } from '../storage/pg-pool.js';
import { toErrorMessage, errorToString } from '../utils/errors.js';
import type { AuditChain } from '../logging/audit-chain.js';
import type { AuthService } from '../security/auth.js';
import type { AlertManager } from '../telemetry/alert-manager.js';
import type { SoulManager } from '../soul/manager.js';
import type { WorkflowManager } from '../workflow/workflow-manager.js';
import type { AppModule } from './types.js';

// ------------------------------------------------------------------
// Dependency interfaces for each init phase
// ------------------------------------------------------------------

export interface SecurityPostAuthDeps {
  authService: AuthService;
  auditChain: AuditChain;
}

export interface SecurityLateDeps {
  auditChain: AuditChain;
  getAlertManager: () => AlertManager | null;
}

// ------------------------------------------------------------------
// SecurityModule
// ------------------------------------------------------------------

export class SecurityModule implements AppModule {
  private config!: Config;
  private logger!: SecureLogger;

  // --- Phase 1: early (pre-DB) ---
  private keyringManager: KeyringManager | null = null;
  private secretsManager: SecretsManager | null = null;
  private tlsManager: TlsManager | null = null;
  /** Own secrets that this start generated, as nobody had provided them. */
  private readonly generatedSecrets = new Set<string>();
  /**
   * What Vault or the keyring answered for the secrets that the environment lacks.
   * Only what is 'absent' may be stored there: a start never replaces a secret.
   */
  private readonly storedSecrets = new Map<string, 'found' | 'absent' | 'unreadable'>();
  /** Secrets that the environment lacked at the start. */
  private missingSecrets = new Set<string>();
  /** Own secrets that are the same as at the last start. */
  private readonly unchangedSecrets = new Set<string>();
  /** The value of each own secret that the gateway works with. */
  private readonly usedSecrets = new Map<string, string>();

  // --- Phase 2: core (post-DB) ---
  private rbacStorage: RBACStorage | null = null;
  private rbac: RBAC | null = null;
  private validator: InputValidator | null = null;
  private rateLimiter: RateLimiterLike | null = null;
  private autonomyAuditStorage: AutonomyAuditStorage | null = null;
  private autonomyAuditManager: AutonomyAuditManager | null = null;
  private athiStorage: AthiStorage | null = null;
  private athiManager: AthiManager | null = null;
  private sraStorage: SraStorage | null = null;
  private sraManager: SraManager | null = null;
  private scanHistoryStore: ScanHistoryStore | null = null;
  private quarantineStorage: QuarantineStorage | null = null;

  // --- Phase 3: post-auth ---
  private rotationStorage: RotationStorage | null = null;
  private rotationManager: SecretRotationManager | null = null;
  private ssoStorage: SsoStorage | null = null;
  private ssoManager: SsoManager | null = null;

  // --- DLP (Phase 136) ---
  private classificationEngine: ClassificationEngine | null = null;
  private classificationStore: ClassificationStore | null = null;
  private dlpPolicyStore: DlpPolicyStore | null = null;
  private egressStore: EgressStore | null = null;
  private dlpScanner: DlpScanner | null = null;
  private dlpManager: DlpManager | null = null;
  private watermarkEngine: WatermarkEngine | null = null;
  private watermarkStore: WatermarkStore | null = null;
  private retentionStore: RetentionStore | null = null;
  private retentionManager: RetentionManager | null = null;

  // --- Phase 4: late ---
  private externalizationGate: ExternalizationGate | null = null;

  // ------------------------------------------------------------------
  // Multi-phase init
  // ------------------------------------------------------------------

  /** Phase 0 — store context (required by AppModule). Actual init is multi-phase. */
  async init(ctx: ModuleContext): Promise<void> {
    this.config = ctx.config;
    this.logger = ctx.logger;
    // Callers must invoke initEarly(), initCore(), initPostAuth(), initLate() explicitly.
  }

  /** Phase 1: keyring, secrets, TLS — runs before DB init. */
  async initEarly(): Promise<void> {
    // Keyring
    const knownSecretKeys = [
      this.config.gateway.auth.tokenSecret,
      this.config.gateway.auth.adminPasswordEnv,
      this.config.logging.audit.signingKeyEnv,
      this.config.security.encryption.keyEnv,
      this.config.model.apiKeyEnv,
      ...(this.config.model.fallbacks ?? []).map((fallback) => fallback.apiKeyEnv),
      'SECUREYEOMAN_WEBHOOK_SECRET',
    ];
    this.missingSecrets = new Set(knownSecretKeys.filter((name) => !getSecret(name)));
    this.keyringManager = initializeKeyring(this.config.security.secretBackend, knownSecretKeys);
    this.logger.debug(
      {
        backend: this.keyringManager.getProvider().name,
      },
      'Keyring initialized'
    );

    // SecretsManager
    const { secretBackend, vault: vaultCfg, encryption } = this.config.security;
    const fileKey = secretBackend === 'file' ? (getSecret(encryption.keyEnv) ?? '') : undefined;
    if (fileKey !== undefined && fileKey.length < 16) {
      // Not generated: the key would have to lie beside the file that it protects
      throw new Error(
        `security.secretBackend "file" encrypts the stored secrets with ${encryption.keyEnv}: ` +
          'set it to 16 characters or more in the environment, or choose another backend'
      );
    }
    const smConfig: SecretsManagerConfig = {
      backend: secretBackend,
      keyringManager: this.keyringManager,
      knownKeys: knownSecretKeys,
      storePath: `${this.config.core.dataDir}/secrets.enc`,
      masterKey: fileKey,
      ...(vaultCfg && {
        vault: {
          address: vaultCfg.address,
          mount: vaultCfg.mount,
          namespace: vaultCfg.namespace,
          token: vaultCfg.tokenEnv ? process.env[vaultCfg.tokenEnv] : undefined,
          roleId: vaultCfg.roleIdEnv ? process.env[vaultCfg.roleIdEnv] : undefined,
          secretId: vaultCfg.secretIdEnv ? process.env[vaultCfg.secretIdEnv] : undefined,
        },
        vaultFallback: vaultCfg.fallback,
      }),
    };
    this.secretsManager = new SecretsManager(smConfig);
    await this.secretsManager.initialize();
    this.logger.debug(
      {
        backend: secretBackend,
      },
      'SecretsManager initialized'
    );

    if (
      secretBackend === 'vault' ||
      secretBackend === 'file' ||
      this.keyringManager.getProvider().name !== 'environment'
    ) {
      await this.loadStoredSecrets(this.secretsManager, this.missingSecrets);
    }

    // Auto-generate cryptographic keys when not provided externally.
    // Each uses randomBytes(32) for 256-bit entropy. They go to the environment only:
    // whether they are used and stored is settled in reconcileAutoSecrets(), when the
    // database can be asked for those of the last start.
    const { randomBytes } = await import('node:crypto');
    for (const name of this.ownSecretNames()) {
      const isUnused =
        name === this.config.security.encryption.keyEnv && !this.config.security.encryption.enabled;
      if (isUnused || getSecret(name)) continue;
      process.env[name] = randomBytes(32).toString('base64url');
      if (this.storedSecrets.get(name) !== 'unreadable') this.generatedSecrets.add(name);
      this.logger.info({ name }, 'Auto-generated secret (none provided externally)');
    }

    // TlsManager
    const tlsCfg = this.config.gateway.tls;
    this.tlsManager = new TlsManager({
      enabled: tlsCfg.enabled,
      certPath: tlsCfg.certPath,
      keyPath: tlsCfg.keyPath,
      caPath: tlsCfg.caPath,
      autoGenerate: tlsCfg.autoGenerate,
      certDir: `${this.config.core.dataDir}/tls`,
    });
    this.logger.debug({ tlsEnabled: tlsCfg.enabled }, 'TlsManager initialized');
  }

  /** The secrets that the gateway generates when nobody provides them. */
  private ownSecretNames(): string[] {
    return [
      this.config.gateway.auth.tokenSecret,
      this.config.logging.audit.signingKeyEnv,
      this.config.security.encryption.keyEnv,
      'SECUREYEOMAN_WEBHOOK_SECRET',
    ];
  }

  /** Takes the secrets that the environment lacks from Vault, the file or the keyring. */
  private async loadStoredSecrets(store: SecretsManager, names: Iterable<string>): Promise<void> {
    for (const name of names) {
      try {
        // The keyring manager has loaded what it found already. An empty variable is none.
        const value = getSecret(name) || (await store.getStored(name));
        if (value) process.env[name] = value;
        this.storedSecrets.set(name, value ? 'found' : 'absent');
      } catch (err) {
        const { secretBackend, vault } = this.config.security;
        if (secretBackend === 'vault' && !vault.fallback) throw err;
        this.storedSecrets.set(name, 'unreadable');
        this.logger.warn(
          { name, error: errorToString(err) },
          'Stored secret cannot be read; it is left as it is, and this start goes on without it'
        );
      }
    }
  }

  /** Phase 2: RBAC, validator, rateLimiter, all early storages — after DB migrations. */
  async initCore(): Promise<void> {
    // Settle which of the auto-generated and the stored secrets are used.
    await this.reconcileAutoSecrets();

    // Storages (zero-arg constructors)
    this.autonomyAuditStorage = new AutonomyAuditStorage();
    this.athiStorage = new AthiStorage();
    this.logger.debug('AthiStorage initialized');
    this.sraStorage = new SraStorage();
    this.logger.debug('SraStorage initialized');
    this.scanHistoryStore = new ScanHistoryStore();
    const dataDir = this.config.core?.dataDir ?? '~/.secureyeoman/data';
    this.quarantineStorage = new QuarantineStorage(dataDir);
    this.logger.debug('ScanHistoryStore + QuarantineStorage initialized');

    // DLP Classification (Phase 136)
    this.classificationStore = new ClassificationStore();
    const dlpCfg = this.config.security.dlp;
    this.classificationEngine = new ClassificationEngine(dlpCfg?.classification ?? {}, {
      logger: this.logger.child({ component: 'ClassificationEngine' }),
    });
    this.logger.debug('DLP classification engine initialized');

    // DLP Outbound Scanning (Phase 136-B)
    this.dlpPolicyStore = new DlpPolicyStore();
    this.egressStore = new EgressStore();
    this.dlpScanner = new DlpScanner(this.classificationEngine, this.dlpPolicyStore);
    this.dlpManager = new DlpManager({
      scanner: this.dlpScanner,
      policyStore: this.dlpPolicyStore,
      egressStore: this.egressStore,
      classificationStore: this.classificationStore,
      logger: this.logger.child({ component: 'DlpManager' }),
    });
    this.logger.debug('DLP outbound scanning initialized');

    // DLP Watermarking (Phase 136-E)
    this.watermarkEngine = new WatermarkEngine();
    this.watermarkStore = new WatermarkStore();
    this.logger.debug('DLP watermark engine initialized');

    // DLP Retention (Phase 136-D)
    this.retentionStore = new RetentionStore();
    this.retentionManager = new RetentionManager({
      retentionStore: this.retentionStore,
      logger: this.logger.child({ component: 'RetentionManager' }),
    });
    this.logger.debug('DLP retention manager initialized');

    // RBAC
    this.rbacStorage = new RBACStorage();
    this.rbac = await initializeRBAC(undefined, this.rbacStorage);
    this.logger.debug('RBAC initialized with persistent storage');

    // Validator & rate limiter
    this.validator = createValidator(this.config.security);
    this.logger.debug('Input validator initialized');
    this.rateLimiter = createRateLimiter(this.config.security);
    this.logger.debug('Rate limiter initialized');
  }

  /** Phase 3: rotation + SSO — after audit chain and auth service are ready. */
  async initPostAuth(deps: SecurityPostAuthDeps): Promise<void> {
    // SSO
    this.ssoStorage = new SsoStorage();
    this.ssoManager = new SsoManager({
      storage: this.ssoStorage,
      authService: deps.authService,
      logger: this.logger.child({ component: 'SsoManager' }),
    });
    this.logger.debug('SSO manager initialized');

    // Secret rotation (conditional)
    if (this.config.security.rotation.enabled) {
      this.rotationStorage = new RotationStorage();
      this.rotationManager = new SecretRotationManager(this.rotationStorage, {
        checkIntervalMs: this.config.security.rotation.checkIntervalMs,
        warningDaysBeforeExpiry: this.config.security.rotation.warningDaysBeforeExpiry,
      });
      await this.trackSecrets(this.rotationManager, this.rotationStorage);

      const { authService, auditChain } = deps;
      this.rotationManager.setCallbacks({
        onStore: (name, newValue, db) => this.storeRotated(name, newValue, db),
        onRotated: () => this.useRotatedSecrets(authService, auditChain, this.ownSecretNames()),
        onWarning: (name, daysLeft) => {
          this.logger.warn({ name, daysLeft }, 'Secret expiring soon');
        },
        onError: (err, name) => {
          this.logger.error({ name, error: errorToString(err) }, 'Secret rotation failed');
        },
      });

      // Sessions from before the last rotation
      const tokenSecretEnv = this.config.gateway.auth.tokenSecret;
      const rotatedAt = (await this.rotationStorage.get(tokenSecretEnv))?.rotatedAt;
      const previous = rotatedAt && (await loadAutoSecret(`${tokenSecretEnv}.previous`));
      if (previous) authService.keepPreviousSecret(previous, rotatedAt);

      // Sessions that another gateway has opened after it rotated the secret. Anybody can
      // send tokens that nobody has signed: look once a second at most.
      let lastLook = 0;
      let look = Promise.resolve();
      authService.setRotatedSecretFinder(() => {
        if (Date.now() - lastLook >= 1000) {
          lastLook = Date.now();
          look = this.useRotatedSecrets(authService, auditChain, [tokenSecretEnv]).catch(
            (err: unknown) => {
              this.logger.error({ error: errorToString(err) }, 'Token secret cannot be read');
            }
          );
        }
        return look;
      });

      this.rotationManager.start();
      this.logger.debug('Secret rotation manager started');
    }
  }

  /** Tells the rotation manager of the secrets of this start. */
  private async trackSecrets(
    manager: SecretRotationManager,
    storage: RotationStorage
  ): Promise<void> {
    const { rotation, encryption } = this.config.security;
    const own: [string, SecretMetadata['category'], number][] = [
      [this.config.gateway.auth.tokenSecret, 'jwt', rotation.tokenRotationIntervalDays],
      [
        this.config.logging.audit.signingKeyEnv,
        'audit_signing',
        rotation.signingKeyRotationIntervalDays,
      ],
      [encryption.keyEnv, 'encryption', 90],
      ['SECUREYEOMAN_WEBHOOK_SECRET', 'api_key', 90],
    ];
    for (const [name, category, days] of own) {
      // One that is still the same is as old as it was, and still whose it was: the gateway
      // does not rotate what somebody else has set
      const tracked = this.unchangedSecrets.has(name) ? await storage.get(name) : null;
      const isInternal =
        this.missingSecrets.has(name) &&
        (tracked ? tracked.source === 'internal' : this.generatedSecrets.has(name));
      const schedule = {
        rotationIntervalDays: isInternal ? days : null,
        autoRotate: isInternal,
        source: isInternal ? ('internal' as const) : ('external' as const),
      };
      if (tracked) {
        await storage.updateSchedule(name, schedule);
        continue;
      }
      const now = Date.now();
      await manager.trackSecret({
        name,
        category,
        createdAt: now,
        expiresAt: isInternal ? now + days * 86_400_000 : null,
        rotatedAt: null,
        ...schedule,
      });
    }

    const adminPasswordEnv = this.config.gateway.auth.adminPasswordEnv;
    if (await storage.get(adminPasswordEnv)) return;
    await manager.trackSecret({
      name: adminPasswordEnv,
      category: 'admin',
      createdAt: Date.now(),
      expiresAt: null,
      rotatedAt: null,
      rotationIntervalDays: null,
      autoRotate: false,
      source: 'external',
    });
  }

  /** Stores a rotated secret wherever the next start looks for it; throws if it cannot. */
  private async storeRotated(name: string, value: string, db: PoolClient): Promise<void> {
    const used = this.usedSecrets.get(name);
    if (used === undefined) throw new Error('its value could not be settled at the start');
    // Another gateway may have rotated it while this one waited for its turn
    const old = (await loadAutoSecret(name, db)) ?? used;
    await this.keepReplaced(name, old, db);
    await saveAutoSecret(name, value, db);
    try {
      await this.secretsManager?.replaceStored(name, old, value);
    } catch (err) {
      // Vault has the last word at a start, else the database has
      if (this.config.security.secretBackend === 'vault') throw err;
      this.logger.warn({ name, error: errorToString(err) }, 'Rotated secret is in the DB only');
    }
  }

  /** Keeps a value of an own secret, before another one takes its place, if it is needed on. */
  private async keepReplaced(name: string, old: string, db?: PoolClient): Promise<void> {
    if (name === this.config.gateway.auth.tokenSecret) {
      // It has encrypted 2FA secrets, OAuth tokens, the credentials of MCP servers and so on
      await createAutoSecret(dataSecretName(name), old, db);
    } else if (name === this.config.logging.audit.signingKeyEnv) {
      // It has signed the entries of the audit chain up to now
      await retireAutoSecret(name, old, db);
    }
  }

  /** Goes on with the secrets that this or another gateway on the database has rotated. */
  private async useRotatedSecrets(
    authService: AuthService,
    auditChain: AuditChain,
    names: string[]
  ): Promise<void> {
    for (const name of names) {
      const value = await loadAutoSecret(name);
      if (!value || !this.usedSecrets.has(name) || value === this.usedSecrets.get(name)) continue;
      process.env[name] = value;
      if (name === this.config.gateway.auth.tokenSecret) authService.updateTokenSecret(value);
      if (name === this.config.logging.audit.signingKeyEnv)
        await auditChain.updateSigningKey(value);
      this.usedSecrets.set(name, value);
      this.logger.info({ name }, 'Secret rotated');
    }
  }

  /** Phase 4: externalizationGate, athiManager, sraManager — after alertManager may exist. */
  async initLate(deps: SecurityLateDeps): Promise<void> {
    // ExternalizationGate (non-fatal)
    try {
      const scanPolicy = this.config.security.sandboxArtifactScanning ?? {};
      const pipeline = new ScannerPipeline(
        [new CodeScanner(), new SecretsScanner(), new DataScanner()],
        { policy: scanPolicy }
      );
      this.externalizationGate = new ExternalizationGate({
        pipeline,
        quarantineStorage: this.quarantineStorage,
        scanHistoryStore: this.scanHistoryStore,
        secretsScanner: new SecretsScanner(),
        policy: scanPolicy,
        getAlertManager: () =>
          deps.getAlertManager()
            ? {
                fire: (
                  type: string,
                  _severity: string,
                  _message: string,
                  _meta?: Record<string, unknown>
                ) => {
                  void deps.getAlertManager()!.evaluate({ [type]: 1 });
                },
              }
            : null,
        auditChain: deps.auditChain
          ? {
              record: async (
                event: string,
                level: string,
                message: string,
                metadata?: Record<string, unknown>
              ): Promise<void> => {
                await deps.auditChain.record({
                  event,
                  level: level as 'info' | 'warn' | 'error' | 'security' | 'debug' | 'trace',
                  message,
                  metadata,
                });
              },
            }
          : null,
      });
      this.logger.debug('ExternalizationGate initialized');
    } catch (err) {
      this.logger.warn(
        {
          reason: errorToString(err),
        },
        'ExternalizationGate initialization failed'
      );
    }

    // AthiManager
    if (this.athiStorage) {
      try {
        const pool = getPool();
        this.athiManager = new AthiManager({
          storage: this.athiStorage,
          pool,
          auditChain: deps.auditChain,
          getAlertManager: deps.getAlertManager,
        });
        this.logger.debug('AthiManager initialized');
      } catch (error) {
        this.logger.warn(
          {
            error: toErrorMessage(error),
          },
          'AthiManager initialization failed (non-fatal)'
        );
      }
    }

    // SraManager
    if (this.sraStorage) {
      try {
        const pool = getPool();
        this.sraManager = new SraManager({
          storage: this.sraStorage,
          pool,
          auditChain: deps.auditChain,
          getAlertManager: deps.getAlertManager,
        });
        await this.sraManager.seedBuiltinBlueprints();
        await this.sraManager.seedComplianceMappings();
        this.logger.debug('SraManager initialized');
      } catch (error) {
        this.logger.warn(
          {
            error: toErrorMessage(error),
          },
          'SraManager initialization failed (non-fatal)'
        );
      }
    }

    // Start retention manager timer (Phase 136-D)
    if (this.retentionManager) {
      this.retentionManager.start();
    }
  }

  // ------------------------------------------------------------------
  // Lazy init helpers
  // ------------------------------------------------------------------

  /** Lazy-init the autonomy audit manager (depends on late-bound managers). */
  getOrCreateAutonomyAuditManager(
    soulManager: SoulManager | null,
    workflowManager: WorkflowManager | null,
    auditChain: AuditChain | null
  ): AutonomyAuditManager | null {
    if (!this.autonomyAuditManager && this.autonomyAuditStorage) {
      this.autonomyAuditManager = new AutonomyAuditManager(
        this.autonomyAuditStorage,
        soulManager,
        workflowManager,
        auditChain
      );
    }
    return this.autonomyAuditManager;
  }

  // ------------------------------------------------------------------
  // Cleanup
  // ------------------------------------------------------------------

  async cleanup(): Promise<void> {
    // Rate limiter
    if (this.rateLimiter) {
      await this.rateLimiter.stop();
    }

    // RBAC cache
    if (this.rbac) {
      this.rbac.clearCache();
    }
    if (this.rbacStorage) {
      this.rbacStorage.close();
      this.rbacStorage = null;
    }

    // Rotation
    if (this.rotationManager) {
      this.rotationManager.stop();
      this.rotationManager = null;
    }
    if (this.rotationStorage) {
      this.rotationStorage.close();
      this.rotationStorage = null;
    }

    // SSO
    if (this.ssoStorage) {
      this.ssoStorage.close();
      this.ssoStorage = null;
      this.ssoManager = null;
    }

    // ATHI
    if (this.athiStorage) {
      this.athiStorage.close();
      this.athiStorage = null;
      this.athiManager = null;
    }

    // SRA
    if (this.sraStorage) {
      this.sraStorage.close();
      this.sraStorage = null;
      this.sraManager = null;
    }

    // Autonomy audit
    if (this.autonomyAuditStorage) {
      this.autonomyAuditStorage.close();
      this.autonomyAuditStorage = null;
      this.autonomyAuditManager = null;
    }

    // Scanning
    if (this.scanHistoryStore) {
      this.scanHistoryStore.close();
      this.scanHistoryStore = null;
    }
    if (this.quarantineStorage) {
      this.quarantineStorage.close();
      this.quarantineStorage = null;
    }
    this.externalizationGate = null;

    // DLP
    if (this.classificationStore) {
      this.classificationStore.close();
      this.classificationStore = null;
    }
    this.classificationEngine = null;

    if (this.dlpPolicyStore) {
      this.dlpPolicyStore.close();
      this.dlpPolicyStore = null;
    }
    if (this.egressStore) {
      this.egressStore.close();
      this.egressStore = null;
    }
    this.dlpScanner = null;
    this.dlpManager = null;

    if (this.watermarkStore) {
      this.watermarkStore.close();
      this.watermarkStore = null;
    }
    this.watermarkEngine = null;

    // Retention (Phase 136-D)
    if (this.retentionManager) {
      this.retentionManager.stop();
      this.retentionManager = null;
    }
    if (this.retentionStore) {
      this.retentionStore.close();
      this.retentionStore = null;
    }
  }

  // ------------------------------------------------------------------
  // Getters
  // ------------------------------------------------------------------

  getKeyringManager(): KeyringManager | null {
    return this.keyringManager;
  }
  getSecretsManager(): SecretsManager | null {
    return this.secretsManager;
  }
  getTlsManager(): TlsManager | null {
    return this.tlsManager;
  }
  getRotationManager(): SecretRotationManager | null {
    return this.rotationManager;
  }
  getRBAC(): RBAC | null {
    return this.rbac;
  }
  getRBACStorage(): RBACStorage | null {
    return this.rbacStorage;
  }
  getValidator(): InputValidator | null {
    return this.validator;
  }
  getRateLimiter(): RateLimiterLike | null {
    return this.rateLimiter;
  }
  getSsoStorage(): SsoStorage | null {
    return this.ssoStorage;
  }
  getSsoManager(): SsoManager | null {
    return this.ssoManager;
  }
  getAthiManager(): AthiManager | null {
    return this.athiManager;
  }
  getSraManager(): SraManager | null {
    return this.sraManager;
  }
  getAutonomyAuditStorage(): AutonomyAuditStorage | null {
    return this.autonomyAuditStorage;
  }
  getAutonomyAuditManager(): AutonomyAuditManager | null {
    return this.autonomyAuditManager;
  }
  getScanHistoryStore(): ScanHistoryStore | null {
    return this.scanHistoryStore;
  }
  getQuarantineStorage(): QuarantineStorage | null {
    return this.quarantineStorage;
  }
  getExternalizationGate(): ExternalizationGate | null {
    return this.externalizationGate;
  }
  getClassificationEngine(): ClassificationEngine | null {
    return this.classificationEngine;
  }
  getClassificationStore(): ClassificationStore | null {
    return this.classificationStore;
  }
  getDlpManager(): DlpManager | null {
    return this.dlpManager;
  }
  getDlpPolicyStore(): DlpPolicyStore | null {
    return this.dlpPolicyStore;
  }
  getWatermarkEngine(): WatermarkEngine | null {
    return this.watermarkEngine;
  }
  getWatermarkStore(): WatermarkStore | null {
    return this.watermarkStore;
  }
  getRetentionStore(): RetentionStore | null {
    return this.retentionStore;
  }
  getRetentionManager(): RetentionManager | null {
    return this.retentionManager;
  }

  /**
   * Settles the value of each own secret, and that every place that keeps it has it.
   *
   * What Vault holds is used, and copied to the DB, which stands in while Vault cannot
   * be read. Otherwise the DB has the word, also over the environment and over the
   * keyring, which gateways with other databases may share. Without either the first
   * start stores what initEarly() left.
   */
  private async reconcileAutoSecrets(): Promise<void> {
    for (const name of this.ownSecretNames()) {
      const current = getSecret(name);
      if (!current) continue;
      const stored = this.storedSecrets.get(name);

      try {
        if (stored === 'found' && this.config.security.secretBackend === 'vault') {
          await this.copyStoredSecret(name, current);
          this.usedSecrets.set(name, current);
          continue;
        }

        const kept = await loadAutoSecret(name);
        const value = kept ?? (await createAutoSecret(name, current));
        process.env[name] = value;
        this.usedSecrets.set(name, value);
        if (kept) this.unchangedSecrets.add(name);
        if (!kept) this.logger.info({ name }, 'Persisted auto-secret to DB');
        else if (kept !== current) this.logger.info({ name }, 'Restored auto-secret from DB');
        if (stored === 'absent') await this.secretsManager?.create(name, value);
      } catch (err) {
        this.logger.warn({ name, error: errorToString(err) }, 'Failed to reconcile auto-secret');
      }
    }

    const tokenSecret = this.config.gateway.auth.tokenSecret;
    const first = await loadAutoSecret(dataSecretName(tokenSecret)).catch((err: unknown) => {
      this.logger.warn({ error: errorToString(err) }, 'The secret for stored data is unreadable');
      return undefined;
    });
    const dataSecret = first ?? getSecret(tokenSecret);
    if (dataSecret) setDataSecret(dataSecret);
  }

  /** Brings the DB copy of a secret up to what Vault holds. */
  private async copyStoredSecret(name: string, value: string): Promise<void> {
    let isReadable = true;
    const copy = await loadAutoSecret(name).catch(() => {
      isReadable = false;
      return undefined;
    });
    if (copy === value) {
      this.unchangedSecrets.add(name);
      return;
    }
    if (copy !== undefined) await this.keepReplaced(name, copy);
    await saveAutoSecret(name, value);
    if (copy !== undefined || !isReadable) {
      this.logger.warn(
        { name },
        'The secret in Vault is not the one of the last start; that one is kept in ' +
          `internal.auto_secrets as ${name}.previous`
      );
    }
  }
}
