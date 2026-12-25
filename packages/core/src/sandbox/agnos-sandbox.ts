/**
 * AgnosSandbox — SecureYeoman sandbox backend for AgnosticOS.
 *
 * daimon (port 8090) keeps the register of sandboxes and offers the credential proxy and the
 * externalization gate. It does not confine a process that it did not start: after its
 * "enforce" call the gateway runs exactly as before. So the task itself runs under the
 * Landlock of LinuxSandbox, or is refused where that is not possible.
 */

import { existsSync } from 'node:fs';
import { getLogger, createNoopLogger, type SecureLogger } from '../logging/logger.js';
import { errorToString } from '../utils/errors.js';
import { LinuxSandbox } from './linux-sandbox.js';
import { refused } from './task-process.js';
import type { Sandbox, SandboxCapabilities, SandboxOptions, SandboxResult } from './types.js';

const REQUEST_TIMEOUT_MS = 10_000;

interface DaimonEnforceResponse {
  sandbox_id: string;
  agent_id: string;
  environment: string;
  backend: string;
  status: string;
  enforcement: {
    landlock: boolean;
    seccomp: boolean;
    namespaces: boolean;
    credential_proxy: boolean;
    externalization_gate: boolean;
  };
}

interface DaimonScanResponse {
  allowed: boolean;
  findings_count: number;
  findings: {
    pattern: string;
    severity: string;
    category: string;
    redacted: string;
  }[];
}

interface DaimonCredProxyResponse {
  agent_id: string;
  status: string;
  listen_addr: string;
  env_vars: Record<string, string>;
  rule_count: number;
  allowed_host_count: number;
}

export class AgnosSandbox implements Sandbox {
  private logger: SecureLogger | null = null;
  private readonly landlock = new LinuxSandbox({ enforceLandlock: true });
  private readonly agentId: string;
  private readonly daimonUrl: string;
  private readonly daimonToken: string;

  constructor(agentId?: string) {
    this.agentId = agentId || `sy-${process.pid}`;
    this.daimonUrl = process.env.AGNOS_RUNTIME_URL || 'http://127.0.0.1:8090';
    this.daimonToken = process.env.AGNOS_API_KEY || '';
  }

  private getLogger(): SecureLogger {
    if (!this.logger) {
      try {
        this.logger = getLogger().child({ component: 'AgnosSandbox' });
      } catch {
        return createNoopLogger();
      }
    }
    return this.logger;
  }

  isAvailable(): boolean {
    return isAgnosticOS() && this.landlock.isAvailable();
  }

  getCapabilities(): SandboxCapabilities {
    return {
      ...this.landlock.getCapabilities(),
      credentialProxy: true,
      tpm: true, // AGNOS has TPM integration
    };
  }

  /**
   * Register the sandbox with daimon and run the task under Landlock.
   */
  async run<T>(fn: () => Promise<T>, opts?: SandboxOptions): Promise<SandboxResult<T>> {
    if (!this.isAvailable()) {
      return refused('AGNOS', 'it needs AgnosticOS or AGNOS_RUNTIME_URL, and Landlock');
    }
    const registered = await this.requestEnforcement(opts);
    const result = await this.landlock.run(fn, opts);
    if (!registered) {
      this.getLogger().warn('AGNOS daimon did not register the sandbox');
      result.violations.push({
        type: 'network',
        description: 'AGNOS daimon did not register the sandbox; Landlock applies without it',
        timestamp: Date.now(),
      });
    }
    return result;
  }

  /**
   * Scan outbound data through AGNOS externalization gate.
   * Call this before sending any data externally. Data that the gate did not check is not
   * allowed out.
   */
  async scanEgress(
    data: string
  ): Promise<{ allowed: boolean; findings: DaimonScanResponse['findings'] }> {
    try {
      const res = await fetch(`${this.daimonUrl}/v1/sandbox/scan-egress`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ agent_id: this.agentId, data }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      // daimon answers 403 when it blocks the data, and the body says why
      if (!res.ok && res.status !== 403) throw new Error(`daimon answered ${res.status}`);
      const body = (await res.json()) as DaimonScanResponse;
      return { allowed: res.ok && body.allowed, findings: body.findings || [] };
    } catch (err) {
      this.getLogger().warn({ error: errorToString(err) }, 'Externalization gate unavailable');
      return { allowed: false, findings: [] };
    }
  }

  /**
   * Start credential proxy via AGNOS daimon.
   * Returns env vars to set in child processes.
   */
  async startCredentialProxy(
    rules: { host_pattern: string; header_name: string; header_value: string }[],
    allowedHosts: string[]
  ): Promise<Record<string, string>> {
    try {
      const res = await fetch(`${this.daimonUrl}/v1/sandbox/credential-proxy/start`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          agent_id: this.agentId,
          rules,
          allowed_hosts: allowedHosts,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!res.ok) return {};
      const body = (await res.json()) as DaimonCredProxyResponse;
      return body.env_vars || {};
    } catch {
      return {};
    }
  }

  /**
   * Submit a Landlock policy to AGNOS for kernel enforcement.
   * This is the same endpoint SY's landlock-mapper already targets.
   */
  async applyLandlockPolicy(policy: {
    name: string;
    filesystemRules: { path: string; access: string[] }[];
    networkRules: { port: number; access: string[] }[];
    resourceLimits: { maxMemoryBytes: number; cpuQuotaPercent: number };
    requireCredentialProxy: boolean;
  }): Promise<{ ok: boolean; policyId?: string }> {
    try {
      const res = await fetch(`${this.daimonUrl}/v1/policies/landlock`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ ...policy, agentId: this.agentId }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!res.ok) return { ok: false };
      const body = (await res.json()) as { policy_id: string };
      return { ok: true, policyId: body.policy_id };
    } catch {
      return { ok: false };
    }
  }

  // -- Private helpers --

  private async requestEnforcement(opts?: SandboxOptions): Promise<DaimonEnforceResponse | null> {
    try {
      const environment = this.inferEnvironment();
      const res = await fetch(`${this.daimonUrl}/v1/sandbox/enforce`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          agent_id: this.agentId,
          environment,
          backend: 'auto',
          options: {
            filesystem: opts?.filesystem,
            resources: opts?.resources,
            network: opts?.network,
            timeout_ms: opts?.timeoutMs,
          },
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!res.ok) return null;
      return (await res.json()) as DaimonEnforceResponse;
    } catch {
      return null;
    }
  }

  private inferEnvironment(): string {
    if (process.env.NODE_ENV === 'production') return 'prod';
    if (process.env.NODE_ENV === 'staging') return 'staging';
    if (process.env.AGNOS_SANDBOX_ENV) return process.env.AGNOS_SANDBOX_ENV;
    return 'staging'; // default to staging when running on AGNOS
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.daimonToken) h.Authorization = `Bearer ${this.daimonToken}`;
    return h;
  }
}

/**
 * Detect if running on AgnosticOS.
 * Use this in SandboxManager's auto-detection logic.
 */
export function isAgnosticOS(): boolean {
  return !!process.env.AGNOS_RUNTIME_URL || existsSync('/etc/agnos/version');
}
