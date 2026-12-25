/**
 * EdgeRuntime — Minimal headless SecureYeoman runtime for edge/IoT devices.
 *
 * Runs only: config, logging, registration with a parent, health and A2A endpoints.
 * Skips: database, brain, soul, spirit, marketplace, dashboard, training, analytics, integrations.
 *
 * Designed for <128 MB RAM and <5s boot on constrained hardware.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import {
  peerIdOf,
  registerWithParent,
  type ParentRegistration,
} from '../a2a/parent-registration.js';
import { TASKS_NOT_ACCEPTED } from '../a2a/types.js';
import { loadConfig, type LoadConfigOptions } from '../config/loader.js';
import { initializeLogger, type SecureLogger } from '../logging/logger.js';
import type { Config } from '@secureyeoman/shared';
import { VERSION } from '../version.js';
import { closeServer } from './close-server.js';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface EdgeRuntimeOptions {
  /** Configuration options */
  config?: LoadConfigOptions;
  /** Parent SY instance URL for registration */
  parentUrl?: string;
  /** Registration token for authenticating with parent */
  registrationToken?: string;
  /** Address at which the parent reaches this node (default: SECUREYEOMAN_EDGE_URL) */
  publicUrl?: string;
  /** Port override for edge health/A2A endpoints */
  port?: number;
  /** Host override */
  host?: string;
}

export interface EdgeCapabilities {
  /** Unique node identifier */
  nodeId: string;
  /** Human-readable hostname */
  hostname: string;
  /** Architecture (x64, arm64, riscv64) */
  arch: string;
  /** Platform (linux, darwin) */
  platform: string;
  /** Total memory in MB */
  totalMemoryMb: number;
  /** Available CPU cores */
  cpuCores: number;
  /** Whether GPU is available */
  hasGpu: boolean;
  /** Whether TPU is available */
  hasTpu: boolean;
  /** Whether any AI accelerator (GPU, TPU, NPU, ASIC) is available */
  hasAccelerator: boolean;
  /** Custom capability tags */
  tags: string[];
  /** Measured bandwidth to parent in Mbps (Phase 14B) */
  bandwidthMbps?: number;
  /** Measured latency to parent in ms (Phase 14B) */
  latencyMs?: number;
  /** WireGuard public key (Phase 14B) */
  wireguardPubkey?: string;
}

const MAX_BODY_BYTES = 1_048_576;

// ─── EdgeRuntime Class ──────────────────────────────────────────────────────

export class EdgeRuntime {
  private config: Config | null = null;
  private logger: SecureLogger | null = null;
  private server: Server | null = null;
  private readonly options: EdgeRuntimeOptions;
  private startedAt: number | null = null;
  private shutdownRequested = false;

  constructor(options: EdgeRuntimeOptions = {}) {
    this.options = options;
  }

  // ── Initialization ──────────────────────────────────────────────────────

  async initialize(): Promise<void> {
    const initStart = performance.now();

    // Step 1: Load config (edge-minimal subset)
    this.config = this.loadConfig();

    // Step 2: Logger
    this.logger = initializeLogger(
      this.config.logging ?? {
        level: 'info',
        format: 'json',
        output: [{ type: 'stdout', format: 'json' }],
        audit: { enabled: false },
      }
    );
    this.logger.info({ version: VERSION }, 'SecureYeoman Edge starting');

    // Step 3: Start HTTP server (health + A2A endpoints only)
    await this.startServer();

    this.startedAt = Date.now();
    const elapsed = (performance.now() - initStart).toFixed(0);
    this.logger.info(
      { elapsedMs: elapsed, port: this.config.gateway.port },
      'SecureYeoman Edge ready'
    );
  }

  private loadConfig(): Config {
    const config = loadConfig(this.options.config);
    if (this.options.port !== undefined) config.gateway.port = this.options.port;
    if (this.options.host) config.gateway.host = this.options.host;
    return config;
  }

  // ── HTTP Server (minimal) ─────────────────────────────────────────────

  private async startServer(): Promise<void> {
    const { host, port } = this.config!.gateway;

    const server = createServer((req, res) => {
      const route = `${req.method} ${req.url}`;

      if (route === 'GET /health') {
        this.sendJson(res, 200, {
          status: 'ok',
          mode: 'edge',
          version: VERSION,
          uptime: this.startedAt ? Date.now() - this.startedAt : 0,
          capabilities: this.getCapabilities(),
        });
      } else if (route === 'GET /.well-known/a2a-agent') {
        // The parent asks this when the node registers
        this.sendJson(res, 200, {
          id: this.getPeerId(),
          name: os.hostname(),
          publicKey: '',
          capabilities: [],
        });
      } else if (route === 'GET /api/v1/a2a/capabilities') {
        this.sendJson(res, 200, { capabilities: this.getCapabilities() });
      } else if (route === 'POST /api/v1/a2a/receive') {
        void this.handleA2AReceive(req, res);
      } else {
        this.sendJson(res, 404, { error: 'Not found' });
      }
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
    // Port 0 asks for any free one.
    this.config!.gateway.port = (server.address() as AddressInfo).port;
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  // ── A2A Message Handler ───────────────────────────────────────────────

  private async handleA2AReceive(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      // Read to the end in any case: whoever still sends does not see an answer.
      for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size <= MAX_BODY_BYTES) chunks.push(chunk);
      }
      if (size > MAX_BODY_BYTES) {
        this.sendJson(res, 413, { error: 'Request body too large' });
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));

      if (!this.config?.a2a?.enabled) {
        this.sendJson(res, 503, { error: 'A2A not initialized' });
        return;
      }

      this.logger?.debug({ type: body.type, from: body.fromPeerId }, 'A2A message received');
      if (body.type === 'a2a:delegate') {
        this.sendJson(res, 501, { error: TASKS_NOT_ACCEPTED });
        return;
      }
      this.sendJson(res, 200, { ok: true, received: body.type });
    } catch (err) {
      this.logger?.error({ err }, 'A2A receive error');
      this.sendJson(res, 400, { error: err instanceof Error ? err.message : 'Bad request' });
    }
  }

  // ── Registration ──────────────────────────────────────────────────────

  /**
   * Registers the edge node that listens on this port with a parent. That can be another process:
   * this runtime need not be initialized.
   */
  async registerWithParent(parentUrl: string, token?: string): Promise<ParentRegistration> {
    this.config ??= this.loadConfig();
    const registration = await registerWithParent({
      parentUrl,
      token,
      publicUrl: this.getPublicUrl(),
      publicUrlEnv: 'SECUREYEOMAN_EDGE_URL',
      host: this.config.gateway.host,
      port: this.config.gateway.port,
      peerId: this.getPeerId(),
      node: { capabilities: this.getCapabilities(), version: VERSION },
    });
    this.logger?.info({ parentUrl, ...registration }, 'Registered with parent instance');
    return registration;
  }

  private getPublicUrl(): string | undefined {
    return (this.options.publicUrl ?? process.env.SECUREYEOMAN_EDGE_URL) || undefined;
  }

  private getPeerId(): string {
    return peerIdOf(this.getPublicUrl(), this.getNodeId(), this.config!.gateway.port);
  }

  // ── Capabilities ──────────────────────────────────────────────────────

  getCapabilities(): EdgeCapabilities {
    const hasGpu = this.detectGpu();
    const hasTpu = this.detectTpu();
    const hasNpu = this.detectNpu();
    return {
      nodeId: this.getNodeId(),
      hostname: os.hostname(),
      arch: os.arch(),
      platform: os.platform(),
      totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
      cpuCores: os.cpus().length,
      hasGpu,
      hasTpu,
      hasAccelerator: hasGpu || hasTpu || hasNpu,
      tags: this.getCapabilityTags(),
    };
  }

  private getNodeId(): string {
    // Stable node ID from hostname + MAC address
    const interfaces = os.networkInterfaces();
    let mac = '';
    for (const ifaces of Object.values(interfaces)) {
      for (const iface of ifaces ?? []) {
        if (!iface.internal && iface.mac !== '00:00:00:00:00:00') {
          mac = iface.mac;
          break;
        }
      }
      if (mac) break;
    }
    return createHash('sha256').update(`${os.hostname()}:${mac}`).digest('hex').slice(0, 16);
  }

  private detectGpu(): boolean {
    // NVIDIA GPU
    if (existsSync('/dev/nvidia0')) return true;
    // AMD GPU via DRI
    if (existsSync('/dev/dri/renderD128')) return true;
    return false;
  }

  private detectTpu(): boolean {
    // Google TPU via /dev/accel* (matching ai-hwaccel/Ifran detection)
    if (!existsSync('/sys/class/accel')) return false;
    try {
      const entries = readdirSync('/sys/class/accel');
      for (const entry of entries) {
        if (!entry.startsWith('accel')) continue;
        // Exclude AMD XDNA devices
        try {
          const target = readlinkSync(join('/sys/class/accel', entry, 'device', 'driver'));
          if (target.includes('amdxdna')) continue;
        } catch {
          // No driver link — may still be TPU
        }
        return true;
      }
    } catch {
      // No accel devices
    }
    return false;
  }

  private detectNpu(): boolean {
    // Intel NPU (Meteor Lake+)
    if (existsSync('/sys/class/misc/intel_npu')) return true;
    // AMD XDNA NPU
    if (existsSync('/sys/class/accel')) {
      try {
        const entries = readdirSync('/sys/class/accel');
        for (const entry of entries) {
          try {
            const target = readlinkSync(join('/sys/class/accel', entry, 'device', 'driver'));
            if (target.includes('amdxdna')) return true;
          } catch {
            continue;
          }
        }
      } catch {
        // No accel devices
      }
    }
    return false;
  }

  private getCapabilityTags(): string[] {
    const tags: string[] = [];

    if (os.arch() === 'arm64') tags.push('arm64');
    if (os.arch() === 'x64') tags.push('x64');
    if (this.detectGpu()) tags.push('gpu');
    if (this.detectTpu()) tags.push('tpu');
    if (this.detectNpu()) tags.push('npu');
    if (os.totalmem() > 4 * 1024 * 1024 * 1024) tags.push('high-memory');
    if (os.cpus().length >= 4) tags.push('multi-core');

    // Check for custom tags in env
    const customTags = process.env.SECUREYEOMAN_EDGE_TAGS;
    if (customTags) {
      tags.push(...customTags.split(',').map((t) => t.trim()));
    }

    return tags;
  }

  // ── Shutdown ──────────────────────────────────────────────────────────

  async shutdown(): Promise<void> {
    if (this.shutdownRequested) return;
    this.shutdownRequested = true;

    this.logger?.info('SecureYeoman Edge shutting down');

    if (this.server) await closeServer(this.server);

    this.logger?.info('SecureYeoman Edge shutdown complete');
  }
}

// ── Factory ─────────────────────────────────────────────────────────────────

export async function createEdgeRuntime(options?: EdgeRuntimeOptions): Promise<EdgeRuntime> {
  const runtime = new EdgeRuntime(options);
  await runtime.initialize();
  return runtime;
}
