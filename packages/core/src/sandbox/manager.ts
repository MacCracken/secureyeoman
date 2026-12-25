/**
 * SandboxManager — Factory and lifecycle manager for sandbox instances.
 *
 * Detects platform capabilities, creates the appropriate Sandbox
 * implementation based on config and capabilities, and exposes
 * status information for health endpoints.
 */

import { getLogger, createNoopLogger, type SecureLogger } from '../logging/logger.js';
import type { AuditChain } from '../logging/audit-chain.js';
import type {
  Sandbox,
  SandboxCapabilities,
  SandboxTechnologyStatus,
  SandboxHealthStatus,
  SandboxResult,
} from './types.js';
import { SANDBOX_STRENGTH } from './types.js';
import { NoopSandbox } from './noop-sandbox.js';
import { LinuxSandbox } from './linux-sandbox.js';
import { DarwinSandbox } from './darwin-sandbox.js';
import { GVisorSandbox } from './gvisor-sandbox.js';
import { WasmSandbox } from './wasm-sandbox.js';
import { SGX_MISSING, SgxSandbox } from './sgx-sandbox.js';
import { SEV_MISSING, SevSandbox } from './sev-sandbox.js';
import { FirecrackerSandbox } from './firecracker-sandbox.js';
import { AgnosSandbox, isAgnosticOS } from './agnos-sandbox.js';
import { SyAgnosSandbox } from './sy-agnos-sandbox.js';
import { findProgram, refused } from './task-process.js';
import {
  CredentialProxy,
  type CredentialProxyHandle,
  type CredentialRule,
} from './credential-proxy.js';

export interface SandboxManagerConfig {
  enabled: boolean;
  technology:
    | 'auto'
    | 'seccomp'
    | 'landlock'
    | 'gvisor'
    | 'wasm'
    | 'sgx'
    | 'sev'
    | 'firecracker'
    | 'agnos'
    | 'sy-agnos'
    | 'none';
  allowedReadPaths: string[];
  allowedWritePaths: string[];
  maxMemoryMb: number;
  maxCpuPercent: number;
  maxFileSizeMb: number;
  networkAllowed: boolean;
  /** Firecracker-specific options. Passed to FirecrackerSandbox constructor. */
  firecracker?: {
    firecrackerPath?: string;
    jailerPath?: string;
    kernelPath?: string;
    rootfsPath?: string;
    memorySizeMb?: number;
    vcpuCount?: number;
    useJailer?: boolean;
    enableNetwork?: boolean;
  };
  /** sy-agnos container sandbox options. */
  syAgnos?: {
    imageName?: string;
    containerRuntime?: 'docker' | 'podman';
  };
}

export interface SandboxManagerDeps {
  logger?: SecureLogger;
  auditChain?: AuditChain;
}

/** Stands for a technology of the configuration that has no implementation. */
class UnimplementedSandbox implements Sandbox {
  constructor(private readonly technology: string) {}

  isAvailable(): boolean {
    return false;
  }

  getCapabilities(): SandboxCapabilities {
    return new NoopSandbox().getCapabilities();
  }

  run<T>(): Promise<SandboxResult<T>> {
    return Promise.resolve(refused(this.technology, 'this sandbox is not implemented'));
  }
}

export class SandboxManager {
  private readonly config: SandboxManagerConfig;
  private readonly deps: SandboxManagerDeps;
  private sandbox: Sandbox | null = null;
  /** Of the sandbox that is in use; 0 when it does not confine a task. */
  private strength = 0;
  private capabilities: SandboxCapabilities | null = null;
  private logger: SecureLogger | null = null;
  private proxyHandle: CredentialProxyHandle | null = null;

  constructor(config: SandboxManagerConfig, deps: SandboxManagerDeps = {}) {
    this.config = config;
    this.deps = deps;
  }

  private getLogger(): SecureLogger {
    if (this.deps.logger) return this.deps.logger;
    if (!this.logger) {
      try {
        this.logger = getLogger().child({ component: 'SandboxManager' });
      } catch {
        return createNoopLogger();
      }
    }
    return this.logger;
  }

  /**
   * Detect platform sandbox capabilities.
   */
  detect(): SandboxCapabilities {
    if (this.capabilities) return this.capabilities;

    const platform = process.platform;
    const platformKey: SandboxCapabilities['platform'] =
      platform === 'linux'
        ? 'linux'
        : platform === 'darwin'
          ? 'darwin'
          : platform === 'win32'
            ? 'win32'
            : 'other';

    if (platformKey === 'linux') {
      const linux = new LinuxSandbox();
      this.capabilities = linux.getCapabilities();
    } else if (platformKey === 'darwin') {
      const darwin = new DarwinSandbox();
      this.capabilities = darwin.getCapabilities();
    } else {
      this.capabilities = {
        landlock: false,
        seccomp: false,
        namespaces: false,
        rlimits: false,
        platform: platformKey,
      };
    }

    this.getLogger().info(
      {
        ...this.capabilities,
      },
      'Sandbox capabilities detected'
    );

    return this.capabilities;
  }

  /**
   * Use the sandbox that the owner named. One that cannot work here refuses every task: to run
   * them without it would leave the owner believing in a protection that is not there.
   */
  private useNamed(instance: Sandbox, technology: string): Sandbox {
    if (instance.isAvailable()) {
      this.strength = SANDBOX_STRENGTH[technology] ?? 0;
      this.getLogger().info({ technology }, 'Using the configured sandbox');
    } else {
      this.getLogger().warn(
        { technology },
        'The configured sandbox is not available here: every task will be refused'
      );
    }
    return instance;
  }

  /**
   * Create the appropriate sandbox implementation based on config and capabilities.
   */
  createSandbox(): Sandbox {
    if (this.sandbox) return this.sandbox;
    this.strength = 0;

    if (!this.config.enabled || this.config.technology === 'none') {
      this.getLogger().info('Sandbox disabled by configuration');
      this.sandbox = new NoopSandbox();
      return this.sandbox;
    }

    this.sandbox = this.resolveBackend();
    return this.sandbox;
  }

  /**
   * Resolve the sandbox backend based on config technology and platform capabilities.
   */
  private resolveBackend(): Sandbox {
    const tech = this.config.technology;
    const caps = this.detect();

    switch (tech) {
      case 'auto':
        return this.resolveAuto(caps);
      case 'sy-agnos':
        return this.useNamed(new SyAgnosSandbox(this.config.syAgnos), tech);
      case 'agnos':
        return this.useNamed(new AgnosSandbox(), tech);
      case 'landlock':
        return this.useNamed(new LinuxSandbox({ enforceLandlock: true }), tech);
      case 'gvisor':
        return this.useNamed(new GVisorSandbox(), tech);
      case 'wasm':
        return this.useNamed(new WasmSandbox(), tech);
      case 'sgx':
        return this.useNamed(new SgxSandbox(), tech);
      case 'sev':
        return this.useNamed(new SevSandbox(), tech);
      case 'firecracker':
        return this.useNamed(new FirecrackerSandbox(this.config.firecracker), tech);
      default:
        // seccomp is not implemented as a sandbox of its own
        return this.useNamed(new UnimplementedSandbox(tech), tech);
    }
  }

  /**
   * Auto-detect the best available sandbox for the current platform.
   *
   * Ranks technologies by isolation strength and selects the strongest available:
   * Firecracker > sy-agnos(88) > SEV > SGX > sy-agnos(80) > gVisor > AGNOS > Landlock > WASM > Darwin
   * Where there is none, tasks run without isolation and every result says so.
   */
  private resolveAuto(caps: SandboxCapabilities): Sandbox {
    // Build candidates in strength order
    const candidates: { label: string; strength: number; create: () => Sandbox }[] = [];

    if (caps.platform === 'linux') {
      candidates.push({
        label: 'Firecracker microVM',
        strength: SANDBOX_STRENGTH.firecracker ?? 90,
        create: () => new FirecrackerSandbox(this.config.firecracker),
      });
      candidates.push({
        label: 'SEV-SNP (QEMU)',
        strength: SANDBOX_STRENGTH.sev ?? 85,
        create: () => new SevSandbox(),
      });
      candidates.push({
        label: 'SGX (Gramine)',
        strength: SANDBOX_STRENGTH.sgx ?? 80,
        create: () => new SgxSandbox(),
      });

      // sy-agnos container sandbox — dynamic strength based on image tier
      const syAgnosSandbox = new SyAgnosSandbox(this.config.syAgnos);
      if (syAgnosSandbox.isAvailable()) {
        const syAgnosStrength = syAgnosSandbox.detectStrength();
        candidates.push({
          label: 'sy-agnos container',
          strength: syAgnosStrength,
          create: () => syAgnosSandbox,
        });
      }

      candidates.push({
        label: 'gVisor (runsc)',
        strength: SANDBOX_STRENGTH.gvisor ?? 70,
        create: () => new GVisorSandbox(),
      });

      if (isAgnosticOS()) {
        candidates.push({
          label: 'AGNOS kernel sandbox',
          strength: SANDBOX_STRENGTH.agnos ?? 50,
          create: () => new AgnosSandbox(),
        });
      }

      candidates.push({
        label: caps.landlock ? 'Linux (Landlock)' : 'Linux (checks only, no isolation)',
        strength: caps.landlock ? (SANDBOX_STRENGTH.landlock ?? 50) : 0,
        create: () => new LinuxSandbox({ enforceLandlock: caps.landlock }),
      });

      candidates.push({
        label: 'WASM isolate',
        strength: SANDBOX_STRENGTH.wasm ?? 40,
        create: () => new WasmSandbox(),
      });
    } else if (caps.platform === 'darwin') {
      candidates.push({
        label: 'macOS sandbox-exec',
        strength: SANDBOX_STRENGTH.darwin ?? 30,
        create: () => new DarwinSandbox(),
      });
      candidates.push({
        label: 'WASM isolate',
        strength: SANDBOX_STRENGTH.wasm ?? 40,
        create: () => new WasmSandbox(),
      });
    }

    // Sort by strength descending, try each
    candidates.sort((a, b) => b.strength - a.strength);

    for (const candidate of candidates) {
      const instance = candidate.create();
      if (instance.isAvailable()) {
        this.strength = candidate.strength;
        const log = this.getLogger();
        if (candidate.strength > 0) {
          log.info(
            { technology: candidate.label, strength: candidate.strength },
            `Auto-selected sandbox: ${candidate.label} (strength ${candidate.strength})`
          );
        } else {
          log.warn('No sandbox available on this host: tasks run without isolation');
        }
        return instance;
      }
    }

    this.getLogger().warn(
      { platform: caps.platform },
      'No sandbox available for platform, falling back to NoopSandbox'
    );
    return new NoopSandbox('No sandbox is available on this platform');
  }

  /**
   * Create a sandbox for a specific task, potentially overriding the global technology.
   * Returns a one-off sandbox instance without caching it.
   */
  createSandboxForTask(technology?: SandboxManagerConfig['technology']): Sandbox {
    if (!technology || technology === this.config.technology) {
      return this.createSandbox();
    }

    // Create a temporary manager with the override
    const overrideConfig = { ...this.config, technology };
    const tempManager = new SandboxManager(overrideConfig, this.deps);
    return tempManager.createSandbox();
  }

  /**
   * Probe all sandbox technologies and return detailed availability info.
   * Used by `GET /api/v1/sandbox/capabilities`.
   */
  probeCapabilities(): SandboxTechnologyStatus[] {
    const caps = this.detect();
    const results: SandboxTechnologyStatus[] = [];

    const technologies: {
      name: string;
      create: () => Sandbox;
      prerequisites: () => { missing: string[]; hint: string };
    }[] = [
      {
        name: 'firecracker',
        create: () => new FirecrackerSandbox(this.config.firecracker),
        prerequisites: () => {
          const missing = new FirecrackerSandbox(this.config.firecracker).missingPrerequisites();
          return {
            missing,
            hint: missing.some((m) => m.startsWith('guest'))
              ? 'Run scripts/build-firecracker-rootfs.sh to build kernel + rootfs'
              : '',
          };
        },
      },
      {
        name: 'gvisor',
        create: () => new GVisorSandbox(),
        prerequisites: () => {
          const missing: string[] = [];
          if (caps.platform !== 'linux') missing.push('Linux OS');
          if (!findProgram('runsc')) missing.push('runsc binary (gVisor)');
          return {
            missing,
            hint: missing.length
              ? 'Install gVisor: https://gvisor.dev/docs/user_guide/install/'
              : '',
          };
        },
      },
      {
        name: 'sgx',
        create: () => new SgxSandbox(),
        prerequisites: () => ({ missing: [SGX_MISSING], hint: '' }),
      },
      {
        name: 'sev',
        create: () => new SevSandbox(),
        prerequisites: () => ({ missing: [SEV_MISSING], hint: '' }),
      },
      {
        name: 'landlock',
        create: () => new LinuxSandbox({ enforceLandlock: true }),
        prerequisites: () => {
          const missing: string[] = [];
          if (caps.platform !== 'linux') missing.push('Linux OS');
          if (!caps.landlock) missing.push('Linux 6.2+ with Landlock, setpriv of util-linux 2.41+');
          return { missing, hint: '' };
        },
      },
      {
        name: 'sy-agnos',
        create: () => new SyAgnosSandbox(this.config.syAgnos),
        prerequisites: () => {
          const missing: string[] = [];
          if (caps.platform !== 'linux') missing.push('Linux OS');
          if (!findProgram('docker') && !findProgram('podman')) {
            missing.push('docker or podman runtime');
          }
          if (!missing.length && !new SyAgnosSandbox(this.config.syAgnos).isAvailable()) {
            missing.push('sy-agnos container image');
          }
          return {
            missing,
            hint: missing.length ? 'Install Docker/Podman and pull the sy-agnos image' : '',
          };
        },
      },
      {
        name: 'wasm',
        create: () => new WasmSandbox(),
        prerequisites: () => ({
          missing: new WasmSandbox().isAvailable() ? [] : ['isolated-vm module (Node.js only)'],
          hint: '',
        }),
      },
    ];

    for (const tech of technologies) {
      const instance = tech.create();
      const prereqs = tech.prerequisites();
      results.push({
        technology: tech.name,
        available: instance.isAvailable(),
        strength: SANDBOX_STRENGTH[tech.name] ?? 0,
        missingPrerequisites: prereqs.missing,
        installHint: prereqs.hint,
      });
    }

    return results.sort((a, b) => b.strength - a.strength);
  }

  /**
   * Perform a health check on the active sandbox technology.
   * Attempts a minimal execution to verify the sandbox is functional. A task that ran without
   * the isolation that the configuration asks for is not healthy.
   */
  async healthCheck(): Promise<SandboxHealthStatus> {
    const start = Date.now();
    const sandbox = this.createSandbox();
    const technology = sandbox.constructor.name;

    try {
      const result = await sandbox.run(async () => 'health-ok', {
        timeoutMs: 10000,
        network: { allowed: this.config.networkAllowed },
      });
      const durationMs = Date.now() - start;
      const unconfined = result.violations.find((v) => v.type === 'isolation');

      return {
        healthy: result.success && result.result === 'health-ok' && !unconfined,
        technology,
        lastChecked: new Date().toISOString(),
        checkDurationMs: durationMs,
        error: result.success
          ? (unconfined?.description ?? null)
          : (result.error?.message ?? 'Unknown error'),
      };
    } catch (error) {
      return {
        healthy: false,
        technology,
        lastChecked: new Date().toISOString(),
        checkDurationMs: Date.now() - start,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Switch sandbox technology without restart.
   * Invalidates the cached sandbox instance so the next createSandbox() uses the new technology.
   */
  switchTechnology(technology: SandboxManagerConfig['technology']): void {
    this.getLogger().info(
      { from: this.config.technology, to: technology },
      'Switching sandbox technology'
    );
    (this.config as { technology: string }).technology = technology;
    this.sandbox = null;
    this.capabilities = null;
  }

  /**
   * Get sandbox capabilities.
   */
  getCapabilities(): SandboxCapabilities {
    return this.detect();
  }

  /**
   * Get the sandbox config.
   */
  getConfig(): SandboxManagerConfig {
    return this.config;
  }

  /**
   * Whether sandboxing is enabled in config.
   */
  isEnabled(): boolean {
    return this.config.enabled && this.config.technology !== 'none';
  }

  /**
   * Start the credential proxy with the given rules and allowed hosts.
   * Returns the proxy URL (e.g. `http://127.0.0.1:PORT`).
   * Calling startProxy() when one is already running replaces it.
   */
  async startProxy(credentials: CredentialRule[], allowedHosts: string[]): Promise<string> {
    // On AGNOS, delegate to daimon's credential proxy
    if (this.sandbox instanceof AgnosSandbox) {
      const envVars = await this.sandbox.startCredentialProxy(
        credentials.map((c) => ({
          host_pattern: c.host,
          header_name: c.headerName,
          header_value: c.headerValue,
        })),
        allowedHosts
      );
      // daimon 2026.3 reports success with port 0 for a proxy that does not listen
      if (envVars.http_proxy && !envVars.http_proxy.endsWith(':0')) {
        this.getLogger().info(
          { url: envVars.http_proxy },
          'Credential proxy started via AGNOS daimon'
        );
        return envVars.http_proxy;
      }
      // Fall through to local proxy if AGNOS proxy failed
      this.getLogger().warn('AGNOS credential proxy unavailable, falling back to local proxy');
    }

    if (this.proxyHandle) {
      await this.proxyHandle.stop().catch((err: unknown) => {
        this.getLogger().warn({ error: String(err) }, 'Failed to stop previous credential proxy');
      });
      this.proxyHandle = null;
    }

    const proxy = new CredentialProxy({ credentials, allowedHosts });
    this.proxyHandle = await proxy.start();

    this.getLogger().info({ url: this.proxyHandle.proxyUrl }, 'Credential proxy started');
    return this.proxyHandle.proxyUrl;
  }

  /**
   * Stop the running credential proxy, if any.
   */
  async stopProxy(): Promise<void> {
    if (!this.proxyHandle) return;
    await this.proxyHandle.stop();
    this.proxyHandle = null;
    this.getLogger().info('Credential proxy stopped');
  }

  /**
   * Get status info for the /api/v1/sandbox/status endpoint.
   */
  getStatus(): {
    enabled: boolean;
    technology: string;
    capabilities: SandboxCapabilities;
    sandboxType: string;
    credentialProxyUrl: string | null;
    strength: number;
  } {
    const sandbox = this.createSandbox();
    return {
      enabled: this.isEnabled(),
      technology: this.config.technology,
      capabilities: this.getCapabilities(),
      sandboxType: sandbox.constructor.name,
      credentialProxyUrl: this.proxyHandle?.proxyUrl ?? null,
      strength: this.strength,
    };
  }
}
