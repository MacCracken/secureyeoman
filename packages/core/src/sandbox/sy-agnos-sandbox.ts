/**
 * SyAgnosSandbox — Container-based sandbox using sy-agnos images.
 *
 * Executes task functions inside a Docker/Podman container built from
 * the sy-agnos image (minimal, dm-verity, or TPM measured boot tiers).
 * Provides read-only root filesystem, memory/CPU limits, and network isolation.
 *
 * A task is refused if the container runtime or the image is missing; it never runs in the
 * gateway process instead. The container has no network, whatever the options of the task say.
 */

import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { getLogger, createNoopLogger, type SecureLogger } from '../logging/logger.js';
import { buildTaskScript, findProgram, refused, runTaskProcess } from './task-process.js';
import type {
  Sandbox,
  SandboxCapabilities,
  SandboxOptions,
  SandboxResult,
  SandboxViolation,
} from './types.js';
import type { AgnosClient, AttestationResult } from '../integrations/agnos/agnos-client.js';
import type { ToolOutputScanner } from '../security/tool-output-scanner.js';

export interface SyAgnosSandboxOptions {
  /** Container image name. Default: 'sy-agnos:latest'. */
  imageName?: string;
  /** Container runtime ('docker' | 'podman'). Default: auto-detect. */
  containerRuntime?: 'docker' | 'podman';
  /** Memory limit in MB. Default: 256. */
  memorySizeMb?: number;
  /** CPU limit (fractional cores). Default: 1. */
  cpuLimit?: number;
  /** AGNOS attestation URL for verification. */
  attestationUrl?: string;
  /** Optional AgnosClient for phylax scanning and attestation. */
  agnosClient?: AgnosClient;
  /** Optional output scanner for phylax integration. */
  outputScanner?: ToolOutputScanner;
  /** Block results with HIGH+ severity phylax findings. Default: false. */
  blockHighSeverity?: boolean;
}

/** sy-agnos release info parsed from /etc/sy-agnos-release. */
interface SyAgnosRelease {
  tier: 'minimal' | 'dmverity' | 'tpm_measured';
  version?: string;
}

export class SyAgnosSandbox implements Sandbox {
  private logger: SecureLogger | null = null;
  private runtimeBinary: string | null = null;
  private available: boolean | null = null;
  private readonly opts: SyAgnosSandboxOptions;

  constructor(opts?: SyAgnosSandboxOptions) {
    this.opts = opts ?? {};
  }

  private getLogger(): SecureLogger {
    if (!this.logger) {
      try {
        this.logger = getLogger().child({ component: 'SyAgnosSandbox' });
      } catch {
        return createNoopLogger();
      }
    }
    return this.logger;
  }

  /**
   * Detect the container runtime binary (docker or podman).
   */
  private detectRuntime(): string | null {
    if (this.runtimeBinary !== null) return this.runtimeBinary || null;

    const explicit = this.opts.containerRuntime;
    const candidates = explicit ? [explicit] : ['docker', 'podman'];

    for (const bin of candidates) {
      const found = findProgram(bin);
      if (found) {
        this.runtimeBinary = found;
        return found;
      }
    }

    this.runtimeBinary = '';
    return null;
  }

  /**
   * Check if the sy-agnos image exists in the local registry.
   */
  private imageExists(): boolean {
    const runtime = this.detectRuntime();
    if (!runtime) return false;

    const imageName = this.opts.imageName ?? 'sy-agnos:latest';
    try {
      execFileSync(runtime, ['image', 'inspect', imageName], {
        stdio: 'pipe',
        timeout: 10000,
      });
      return true;
    } catch {
      return false;
    }
  }

  isAvailable(): boolean {
    if (this.available !== null) return this.available;

    if (process.platform !== 'linux') {
      this.available = false;
      return false;
    }

    const hasRuntime = this.detectRuntime() !== null;
    const hasImage = hasRuntime && this.imageExists();

    this.available = hasRuntime && hasImage;

    if (!this.available) {
      this.getLogger().debug({ hasRuntime, hasImage }, 'sy-agnos availability check');
    }

    return this.available;
  }

  getCapabilities(): SandboxCapabilities {
    return {
      landlock: false,
      seccomp: false,
      namespaces: true,
      rlimits: true,
      platform: process.platform === 'linux' ? 'linux' : 'other',
      syAgnos: this.isAvailable(),
    };
  }

  /**
   * Detect the sy-agnos image tier strength.
   *
   * Returns: 80 (minimal), 85 (dmverity), 88 (tpm_measured).
   */
  detectStrength(): number {
    const runtime = this.detectRuntime();
    if (!runtime) return 80;

    const imageName = this.opts.imageName ?? 'sy-agnos:latest';
    try {
      const output = execFileSync(
        runtime,
        ['run', '--rm', imageName, 'cat', '/etc/sy-agnos-release'],
        { encoding: 'utf-8', stdio: 'pipe', timeout: 15000 }
      ).trim();

      const release = JSON.parse(output) as SyAgnosRelease;
      switch (release.tier) {
        case 'tpm_measured':
          return 88;
        case 'dmverity':
          return 85;
        case 'minimal':
        default:
          return 80;
      }
    } catch {
      this.getLogger().debug('Failed to detect sy-agnos tier, defaulting to minimal (80)');
      return 80;
    }
  }

  /**
   * Check that an AGNOS attestation is complete: the PCR values and a signature are there and
   * have the right form. The signature itself is not verified, so this is no proof of origin.
   */
  async verifyAttestation(agnosClient: AgnosClient): Promise<boolean> {
    try {
      const attestation: AttestationResult = await agnosClient.getAttestation();

      // Verify required PCR registers are present and well-formed (hex strings)
      const requiredPcrs = ['8', '9', '10'];
      const pcrHexPattern = /^[0-9a-f]{16,128}$/i;
      for (const pcr of requiredPcrs) {
        const value = attestation.pcr_values[pcr];
        if (!value) {
          this.getLogger().warn({ missing: pcr }, 'Attestation missing required PCR register');
          return false;
        }
        if (!pcrHexPattern.test(value)) {
          this.getLogger().warn(
            { pcr, value: value.slice(0, 20) },
            'Attestation PCR value malformed'
          );
          return false;
        }
      }

      // Verify HMAC signature is present, non-empty, and looks like a valid signature
      if (!attestation.signature || attestation.signature.length < 32) {
        this.getLogger().warn('Attestation has missing or too-short signature');
        return false;
      }

      this.getLogger().info(
        { algorithm: attestation.algorithm, timestamp: attestation.timestamp },
        'AGNOS attestation is complete (signature not verified)'
      );
      return true;
    } catch (err) {
      this.getLogger().warn(
        { error: err instanceof Error ? err.message : String(err) },
        'AGNOS attestation verification failed'
      );
      return false;
    }
  }

  async run<T>(fn: () => Promise<T>, opts?: SandboxOptions): Promise<SandboxResult<T>> {
    const runtime = this.detectRuntime();
    const imageName = this.opts.imageName ?? 'sy-agnos:latest';
    if (!runtime || !this.isAvailable()) {
      return refused('sy-agnos', `it needs Docker or Podman and the image ${imageName}`);
    }

    const container = `sy-task-${randomUUID()}`;
    const memoryMb = opts?.resources?.maxMemoryMb ?? this.opts.memorySizeMb ?? 256;
    const fileBytes = Math.floor((opts?.resources?.maxFileSizeMb ?? 0) * 1024 * 1024);
    // Also stops a container whose time is up: ending the client of the runtime does not. And
    // unlike `run --rm` it does not hold back the result while the runtime cleans up.
    const removeContainer = () => {
      execFile(runtime, ['rm', '--force', container], (err) => {
        if (err) this.getLogger().debug({ error: err.message }, 'Failed to remove container');
      });
    };
    const result = await runTaskProcess<T>({
      technology: 'sy-agnos',
      command: runtime,
      args: [
        'run',
        '-i',
        `--name=${container}`,
        '--read-only',
        '--tmpfs=/tmp:size=256m',
        `--memory=${memoryMb}m`,
        // The sum of memory and swap: without it the task gets as much swap again
        `--memory-swap=${memoryMb}m`,
        `--cpus=${this.opts.cpuLimit ?? 1}`,
        '--pids-limit=256',
        ...(fileBytes ? [`--ulimit=fsize=${fileBytes}`] : []),
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--network=none',
        imageName,
        'node',
        '--input-type=module',
        '-',
      ],
      // Over standard input, because the runtime may see other directories than the gateway
      input: buildTaskScript(fn),
      // The container does not get this environment; the runtime may need it to find its daemon
      env: process.env,
      timeoutMs: opts?.timeoutMs ?? 30000,
      onGatewayExit: removeContainer,
    });

    removeContainer();
    if (!result.success) return result;

    await this.scanOutput(JSON.stringify(result.result) ?? '', result.violations);
    if (this.opts.blockHighSeverity && result.violations.some((v) => v.type === 'scanning')) {
      return {
        ...result,
        success: false,
        result: undefined,
        error: new Error('Output blocked by phylax scanner: findings of HIGH severity or above'),
      };
    }
    return result;
  }

  /**
   * Run phylax scanning on sandbox output if agnosClient and outputScanner are available.
   */
  private async scanOutput(stdout: string, violations: SandboxViolation[]): Promise<void> {
    const { agnosClient, outputScanner } = this.opts;
    if (!agnosClient || !outputScanner) return;

    try {
      // Use phylax via agnosClient with 5s timeout to avoid blocking sandbox results
      const scanPromise = agnosClient.scanBytes(
        Buffer.from(stdout).toString('base64'),
        'sy-agnos-sandbox-output'
      );
      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => {
          reject(new Error('Phylax scan timeout'));
        }, 5000);
      });
      const scanResult = await Promise.race([scanPromise, timeoutPromise]);

      if (scanResult.findings?.length) {
        for (const finding of scanResult.findings) {
          if (finding.severity === 'HIGH' || finding.severity === 'CRITICAL') {
            violations.push({
              type: 'scanning',
              description: `Phylax ${finding.severity}: ${finding.description}`,
              timestamp: Date.now(),
            });
          }
        }
      }
    } catch (err) {
      this.getLogger().debug(
        { error: err instanceof Error ? err.message : String(err) },
        'Phylax scanning failed (non-fatal)'
      );
    }
  }
}
