/**
 * NoopSandbox — runs tasks without restrictions.
 *
 * Used when sandboxing is disabled, or with a reason when it is enabled but the platform has
 * nothing to offer. The owner believes in a sandbox then, so every result carries the reason.
 */

import { getLogger, createNoopLogger, type SecureLogger } from '../logging/logger.js';
import { unconfined } from './task-process.js';
import type { Sandbox, SandboxCapabilities, SandboxOptions, SandboxResult } from './types.js';

export class NoopSandbox implements Sandbox {
  private warned = false;
  private logger: SecureLogger | null = null;

  constructor(private readonly missingSandbox?: string) {}

  private getLogger(): SecureLogger {
    if (!this.logger) {
      try {
        this.logger = getLogger().child({ component: 'NoopSandbox' });
      } catch {
        return createNoopLogger();
      }
    }
    return this.logger;
  }

  async run<T>(fn: () => Promise<T>, _opts?: SandboxOptions): Promise<SandboxResult<T>> {
    if (!this.warned) {
      this.warned = true;
      this.getLogger().warn(
        `${this.missingSandbox ?? 'Sandbox is disabled'} — tasks are running without restrictions`
      );
    }

    const startTime = Date.now();
    const memBefore = process.memoryUsage().heapUsed;
    const violations = this.missingSandbox ? [unconfined(this.missingSandbox)] : [];

    try {
      const result = await fn();
      const endTime = Date.now();
      const memAfter = process.memoryUsage().heapUsed;

      return {
        success: true,
        result,
        resourceUsage: {
          memoryPeakMb: Math.max(memBefore, memAfter) / 1024 / 1024,
          cpuTimeMs: endTime - startTime,
        },
        violations,
      };
    } catch (error) {
      const endTime = Date.now();
      return {
        success: false,
        error: error instanceof Error ? error : new Error(String(error)),
        resourceUsage: {
          memoryPeakMb: process.memoryUsage().heapUsed / 1024 / 1024,
          cpuTimeMs: endTime - startTime,
        },
        violations,
      };
    }
  }

  getCapabilities(): SandboxCapabilities {
    return {
      landlock: false,
      seccomp: false,
      namespaces: false,
      rlimits: false,
      platform: 'other',
    };
  }

  isAvailable(): boolean {
    return true; // Always available (it's a passthrough)
  }
}
