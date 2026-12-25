/**
 * AgentRuntime — Streamlined SecureYeoman runtime for autonomous agents (Tier 2.5).
 *
 * Includes: soul, AI, delegation, auth (delegated), security (subset), A2A transport.
 * Excludes: brain/RAG, training, analytics, simulation, dashboard, marketplace, TEE.
 *
 * Headless, with a PostgreSQL database of its own.
 * Follows the same pattern as EdgeRuntime but adds personality-driven AI capabilities.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { z } from 'zod';
import { loadConfig, getSecret, type LoadConfigOptions } from '../config/loader.js';
import { initializeLogger, type SecureLogger } from '../logging/logger.js';
import { AuditChain, InMemoryAuditStorage } from '../logging/audit-chain.js';
import { A2AManager } from '../a2a/manager.js';
import { A2AStorage } from '../a2a/storage.js';
import { RemoteDelegationTransport } from '../a2a/transport.js';
import {
  isLoopbackHost,
  peerIdOf,
  registerWithParent,
  type ParentRegistration,
} from '../a2a/parent-registration.js';
import { TASKS_NOT_ACCEPTED } from '../a2a/types.js';
import { closeServer } from '../edge/close-server.js';
import { initPoolFromConfig, closePool } from '../storage/pg-pool.js';
import { runMigrations } from '../storage/migrations/runner.js';
import type { Config, AIRequest, Personality } from '@secureyeoman/shared';
import { secureCompare, sha256 } from '../utils/crypto.js';
import { errorToString } from '../utils/errors.js';
import { VERSION } from '../version.js';
import { ParentAuthDelegate, type ValidatedIdentity } from './parent-auth-delegate.js';
import { KnowledgeDelegate } from './knowledge-delegate.js';
import { AuditForwarder } from './audit-forwarder.js';

// ── Module imports (dynamic to enable tree-shaking) ──────────────────

import { SecurityModule } from '../modules/security-module.js';
import { AuthModule } from '../modules/auth-module.js';
import { AuditModule } from '../modules/audit-module.js';
import { AIModule } from '../modules/ai-module.js';
import { SoulModule } from '../modules/soul-module.js';

// ── Types ────────────────────────────────────────────────────────────

export interface AgentRuntimeOptions {
  /** Configuration options */
  config?: LoadConfigOptions;
  /** Parent SY instance URL for auth delegation / knowledge queries */
  parentUrl?: string;
  /** The agent's own API key or session token at the parent */
  registrationToken?: string;
  /** Token that callers of this agent present (default: SECUREYEOMAN_AGENT_API_TOKEN) */
  apiToken?: string;
  /** Address at which the parent reaches this agent (default: SECUREYEOMAN_AGENT_URL) */
  publicUrl?: string;
  /** Port override */
  port?: number;
  /** Host override */
  host?: string;
  /** Personality name to load at boot (default: the active one) */
  personality?: string;
}

export interface AgentCapabilities {
  nodeId: string;
  hostname: string;
  arch: string;
  platform: string;
  totalMemoryMb: number;
  cpuCores: number;
  hasGpu: boolean;
  mode: 'agent';
  personality: string | null;
  aiProvider: string | null;
  tags: string[];
}

const DEFAULT_PORT = 8099;
const MAX_BODY_BYTES = 1_048_576;

const KnowledgeQuerySchema = z.object({
  query: z.string().min(1),
  personalityId: z.string().optional(),
  limit: z.number().int().positive().max(100).optional(),
  types: z.array(z.string()).optional(),
});

/** What a user of the parent needs there to use a route here: the same as for its counterpart. */
const ROUTE_PERMISSIONS: Record<string, [resource: string, action: string]> = {
  'POST /api/v1/agent/chat': ['chat', 'execute'],
  'POST /api/v1/agent/knowledge': ['brain', 'read'],
  'GET /api/v1/agent/models': ['model', 'read'],
  'GET /api/v1/agent/personality': ['soul', 'read'],
  'POST /api/v1/a2a/receive': ['agents', 'write'],
  'GET /api/v1/a2a/capabilities': ['agents', 'read'],
};

/** An answer other than 200, thrown to end the handling of a request. */
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/** Whether `permission`, such as `chat:read,execute` or `*:*`, covers the action. */
function covers(permission: string, resource: string, action: string): boolean {
  const [res, actions = ''] = permission.split(':');
  return (
    (res === '*' || res === resource) && actions.split(',').some((a) => a === '*' || a === action)
  );
}

// ── AgentRuntime ─────────────────────────────────────────────────────

export class AgentRuntime {
  private config: Config | null = null;
  private logger: SecureLogger | null = null;
  private auditChain: AuditChain | null = null;
  private a2aManager: A2AManager | null = null;
  private server: Server | null = null;
  private readonly options: AgentRuntimeOptions;
  private startedAt: number | null = null;
  private shutdownRequested = false;

  // Modules
  private securityMod: SecurityModule | null = null;
  private authMod: AuthModule | null = null;
  private auditMod: AuditModule | null = null;
  private aiMod: AIModule | null = null;
  private soulMod: SoulModule | null = null;

  // Delegation subsystems (15B)
  private parentAuthDelegate: ParentAuthDelegate | null = null;
  private knowledgeDelegate: KnowledgeDelegate | null = null;
  private auditForwarder: AuditForwarder | null = null;

  private personality: Personality | null = null;
  private apiToken: string | undefined;

  constructor(options: AgentRuntimeOptions = {}) {
    this.options = options;
  }

  // ── Initialization ──────────────────────────────────────────────────

  async initialize(): Promise<void> {
    const initStart = performance.now();

    // Step 1: Load config
    this.config = loadConfig(this.options.config);

    // Apply overrides
    if (this.options.port !== undefined) this.config.gateway.port = this.options.port;
    if (this.options.host) this.config.gateway.host = this.options.host;

    const parentUrl = this.options.parentUrl ?? process.env.SECUREYEOMAN_PARENT_URL;
    const regToken =
      (this.options.registrationToken ?? process.env.SECUREYEOMAN_AGENT_TOKEN) || undefined;
    this.apiToken =
      (this.options.apiToken ?? process.env.SECUREYEOMAN_AGENT_API_TOKEN) || undefined;

    // Whoever reaches the port could spend the owner's model credit.
    if (!this.apiToken && !parentUrl && !isLoopbackHost(this.config.gateway.host)) {
      throw new Error(
        `refusing to answer everyone who reaches ${this.config.gateway.host}: ` +
          'set SECUREYEOMAN_AGENT_API_TOKEN, which callers then send as a bearer token, ' +
          'or SECUREYEOMAN_PARENT_URL, whose users may then call, or listen on 127.0.0.1'
      );
    }

    // Step 2: Logger
    this.logger = initializeLogger(
      this.config.logging ?? {
        level: 'info',
        format: 'json',
        output: [{ type: 'stdout', format: 'json' }],
        audit: { enabled: false },
      }
    );
    this.logger.info({ version: VERSION }, 'SecureYeoman Agent starting');

    // Step 3: Database
    initPoolFromConfig(this.config.core.database);
    await runMigrations();
    this.logger.debug('Database initialized');

    // Step 4: Audit chain (in-memory — lightweight for agent mode)
    const auditStorage = new InMemoryAuditStorage();
    const configuredKey = getSecret('SECUREYEOMAN_SIGNING_KEY');
    if (!configuredKey) {
      this.logger.warn(
        'No SECUREYEOMAN_SIGNING_KEY configured — using random key (audit chain non-persistent)'
      );
    }
    const signingKey = configuredKey ?? crypto.randomUUID();
    this.auditChain = new AuditChain({ storage: auditStorage, signingKey });
    await this.auditChain.initialize();

    // Step 5: Security module (keyring, secrets, RBAC, rate limiter)
    this.securityMod = new SecurityModule();
    await this.securityMod.init({ config: this.config, logger: this.logger });
    await this.securityMod.initEarly();
    await this.securityMod.initCore();
    this.logger.debug('Security module initialized');

    // Step 6: Auth module (delegated to parent when parentUrl is set)
    const rbac = this.securityMod.getRBAC();
    const rateLimiter = this.securityMod.getRateLimiter();
    if (!rbac || !rateLimiter) {
      throw new Error('SecurityModule failed to initialize RBAC or RateLimiter');
    }
    this.authMod = new AuthModule({
      auditChain: this.auditChain,
      rbac,
      rateLimiter,
    });
    await this.authMod.init({ config: this.config, logger: this.logger });
    this.logger.debug('Auth module initialized');

    // Step 7: AI module
    this.aiMod = new AIModule({
      auditChain: this.auditChain,
      getAlertManager: () => null, // Agents don't run alerts
      onConfigUpdate: (updater) => {
        if (this.config) this.config = updater(this.config);
      },
    });
    await this.aiMod.init({ config: this.config, logger: this.logger });
    this.logger.debug('AI module initialized');

    // Step 8: Soul module (personality, skills, spirit)
    this.soulMod = new SoulModule({
      getDepartmentRiskManager: () => null,
    });
    await this.soulMod.init({ config: this.config, logger: this.logger });
    // Skip initEarly (OPA intent — not needed for agents)
    await this.soulMod.initCore({ auditChain: this.auditChain, brainManager: null });
    this.personality = await this.findPersonality(this.options.personality);
    this.logger.debug({ personality: this.personality?.name }, 'Soul module initialized');

    // Step 9: A2A transport (agent as A2A peer)
    if (this.config.a2a?.enabled) {
      const a2aConfig = this.config.a2a ?? {
        enabled: true,
        discoveryMethod: 'manual' as const,
        trustedPeers: [],
        port: this.config.gateway.port,
        maxPeers: 10,
      };

      const a2aStorage = new A2AStorage();
      const transport = new RemoteDelegationTransport({
        logger: this.logger.child({ component: 'A2ATransport' }),
      });

      this.a2aManager = new A2AManager(a2aConfig, {
        storage: a2aStorage,
        transport,
        logger: this.logger.child({ component: 'A2AManager' }),
        auditChain: this.auditChain,
      });
      await this.a2aManager.initialize();
      this.logger.debug('A2A manager initialized');
    }

    // Step 10: Parent delegation subsystems (auth, knowledge, audit)
    if (parentUrl) {
      this.parentAuthDelegate = new ParentAuthDelegate(
        { parentUrl, registrationToken: regToken },
        this.logger
      );

      this.knowledgeDelegate = new KnowledgeDelegate(
        { parentUrl, registrationToken: regToken },
        this.logger
      );

      this.auditForwarder = new AuditForwarder(
        { parentUrl, registrationToken: regToken },
        this.logger
      );
      this.auditForwarder.start();

      this.logger.debug({ parentUrl }, 'Parent delegation subsystems initialized');
    }

    // Step 11: Start HTTP server
    await this.startServer();

    this.startedAt = Date.now();
    const elapsed = (performance.now() - initStart).toFixed(0);
    this.logger.info(
      { elapsedMs: elapsed, port: this.config.gateway.port },
      'SecureYeoman Agent ready'
    );
  }

  /** The personality of that name, or the active one. */
  private async findPersonality(name: string | undefined): Promise<Personality | null> {
    const soulManager = this.soulMod?.getSoulManager();
    if (!soulManager) return null;
    if (!name) return soulManager.getActivePersonality();

    const { personalities } = await soulManager.listPersonalities({ limit: 200 });
    const match = personalities.find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (!match) {
      const names = personalities.map((p) => p.name).join(', ');
      throw new Error(`there is no personality "${name}", only: ${names}`);
    }
    return match;
  }

  // ── HTTP Server ────────────────────────────────────────────────────

  private async startServer(): Promise<void> {
    const { host, port } = this.config!.gateway;

    const server = createServer((req, res) => {
      this.handle(req)
        .then((body) => {
          this.sendJson(res, 200, body);
        })
        .catch((err: unknown) => {
          const status = err instanceof HttpError ? err.status : 500;
          if (status >= 500) this.logger?.error({ err, url: req.url }, 'Agent request failed');
          this.sendJson(res, status, { error: errorToString(err) });
        });
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
    // Port 0 asks for any free one.
    this.config!.gateway.port = (server.address() as AddressInfo).port;
  }

  /** Answers a request, or throws an HttpError. */
  private async handle(req: IncomingMessage): Promise<unknown> {
    const route = `${req.method} ${req.url}`;

    if (route === 'GET /health') {
      return {
        status: 'ok',
        mode: 'agent',
        version: VERSION,
        uptime: this.startedAt ? Date.now() - this.startedAt : 0,
        personality: this.personality?.name ?? null,
        capabilities: this.getCapabilities(),
      };
    }

    // The parent asks this when the agent registers
    if (route === 'GET /.well-known/a2a-agent') {
      return {
        id: this.getPeerId(),
        name: os.hostname(),
        publicKey: '',
        capabilities: [{ name: 'chat', description: 'Conversational AI', version: '1.0' }],
      };
    }

    const permission = ROUTE_PERMISSIONS[route];
    if (!permission) throw new HttpError(404, 'Not found');

    if (route === 'POST /api/v1/a2a/receive') {
      const { type } = await this.readBody(req);
      // The parent has no token for its heartbeats, and learns no more from them than from /health.
      if (type === 'a2a:heartbeat') return { ok: true, received: type };
      await this.authorize(req, ...permission);
      this.logger?.debug({ type }, 'A2A message received');
      if (type === 'a2a:delegate') throw new HttpError(501, TASKS_NOT_ACCEPTED);
      return { ok: true, received: type };
    }

    await this.authorize(req, ...permission);
    switch (route) {
      case 'POST /api/v1/agent/chat':
        return this.chat(await this.readBody(req));
      case 'POST /api/v1/agent/knowledge':
        return this.queryKnowledge(await this.readBody(req));
      case 'GET /api/v1/agent/models':
        return {
          defaultModel: this.config?.model?.provider ?? 'unknown',
          defaultModelName: this.config?.model?.model ?? 'unknown',
        };
      case 'GET /api/v1/agent/personality':
        return {
          personality: this.personality?.name ?? null,
          soulManager: this.soulMod?.getSoulManager() != null,
          spiritManager: this.soulMod?.getSpiritManager() != null,
        };
      default:
        return { capabilities: this.getCapabilities() };
    }
  }

  // ── Chat Handler ───────────────────────────────────────────────────

  private async chat(body: Record<string, unknown>): Promise<unknown> {
    const { message, conversationId } = body;
    if (!message || typeof message !== 'string') throw new HttpError(400, 'message is required');

    const aiClient = this.aiMod?.getAIClient();
    if (!aiClient) throw new HttpError(503, 'AI client not available');

    const systemPrompt = await this.soulMod
      ?.getSoulManager()
      ?.composeSoulPrompt(message, this.personality?.id);

    const chatRequest: AIRequest = {
      messages: [
        { role: 'system', content: systemPrompt || 'You are a helpful assistant.' },
        { role: 'user', content: message },
      ],
      stream: false,
    };
    const response = await aiClient.chat(chatRequest);

    return {
      response: response.content,
      conversationId: conversationId ?? crypto.randomUUID(),
      model: response.model,
      usage: response.usage,
    };
  }

  // ── Knowledge Handler ──────────────────────────────────────────────

  private async queryKnowledge(body: Record<string, unknown>): Promise<unknown> {
    if (!this.knowledgeDelegate) {
      throw new HttpError(503, 'Knowledge delegation not configured (no parent URL)');
    }
    const options = KnowledgeQuerySchema.safeParse(body);
    if (!options.success) throw new HttpError(400, z.prettifyError(options.error));

    try {
      return await this.knowledgeDelegate.query(options.data);
    } catch (err) {
      throw new HttpError(502, errorToString(err));
    }
  }

  // ── Auth Helper ───────────────────────────────────────────────────

  /**
   * Lets the caller pass with the agent's own token, or as a user of the parent who may do the
   * same there. Without a token and a parent the agent listens on loopback only (see initialize)
   * and lets every program of this machine pass, but not the pages in its browsers.
   */
  private async authorize(req: IncomingMessage, resource: string, action: string): Promise<void> {
    if (!this.apiToken && !this.parentAuthDelegate) {
      if (req.headers.origin) throw new HttpError(403, 'Web pages may not call this agent');
      return;
    }

    const { authorization } = req.headers;
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!token) throw new HttpError(401, 'Unauthorized');
    // Hashed, as the comparison takes the same time only for the same length
    if (this.apiToken && secureCompare(sha256(token), sha256(this.apiToken))) return;

    const identity = await this.parentAuthDelegate?.validateToken(token).catch((err: unknown) => {
      throw new HttpError(503, `The token could not be checked: ${errorToString(err)}`);
    });
    if (!identity) throw new HttpError(401, 'Unauthorized');
    if (!this.mayDo(identity, resource, action)) throw new HttpError(403, 'Forbidden');
  }

  private mayDo(identity: ValidatedIdentity, resource: string, action: string): boolean {
    const rbac = this.securityMod?.getRBAC();
    if (!rbac?.checkPermission(identity.role, { resource, action }).granted) return false;
    const { permissions } = identity;
    return permissions.length === 0 || permissions.some((p) => covers(p, resource, action));
  }

  // ── Audit Recording ──────────────────────────────────────────────

  /** Record an audit event locally and forward to parent if configured. */
  recordAudit(event: {
    event: string;
    level: 'info' | 'warn' | 'error';
    message: string;
    userId?: string;
    metadata?: Record<string, unknown>;
  }): void {
    const entry = { ...event, timestamp: Date.now() };

    // Forward to parent if configured
    if (this.auditForwarder) {
      this.auditForwarder.record(entry);
    }

    // Also record locally via audit chain
    this.auditChain
      ?.record({
        ...entry,
        correlationId: crypto.randomUUID(),
      })
      .catch(() => {});
  }

  // ── Registration ───────────────────────────────────────────────────

  /**
   * Registers the agent that listens on this port with a parent. That can be another process:
   * this runtime need not be initialized.
   */
  async registerWithParent(parentUrl: string, token?: string): Promise<ParentRegistration> {
    const registration = await registerWithParent({
      parentUrl,
      token,
      publicUrl: this.getPublicUrl(),
      publicUrlEnv: 'SECUREYEOMAN_AGENT_URL',
      host: this.config?.gateway.host ?? this.options.host ?? '0.0.0.0',
      port: this.getPort(),
      peerId: this.getPeerId(),
    });
    this.logger?.info({ parentUrl, ...registration }, 'Registered with parent instance');
    return registration;
  }

  // ── Capabilities ───────────────────────────────────────────────────

  getCapabilities(): AgentCapabilities {
    return {
      nodeId: this.getNodeId(),
      hostname: os.hostname(),
      arch: os.arch(),
      platform: os.platform(),
      totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
      cpuCores: os.cpus().length,
      hasGpu: this.detectGpu(),
      mode: 'agent',
      personality: this.personality?.name ?? null,
      aiProvider: this.config?.model?.provider ?? null,
      tags: this.getCapabilityTags(),
    };
  }

  // ── Getters ────────────────────────────────────────────────────────

  getConfig(): Config | null {
    return this.config;
  }

  getLogger(): SecureLogger | null {
    return this.logger;
  }

  getAIModule(): AIModule | null {
    return this.aiMod;
  }

  getSoulModule(): SoulModule | null {
    return this.soulMod;
  }

  getParentAuthDelegate(): ParentAuthDelegate | null {
    return this.parentAuthDelegate;
  }

  getKnowledgeDelegate(): KnowledgeDelegate | null {
    return this.knowledgeDelegate;
  }

  getAuditForwarder(): AuditForwarder | null {
    return this.auditForwarder;
  }

  // ── Shutdown ───────────────────────────────────────────────────────

  async shutdown(): Promise<void> {
    if (this.shutdownRequested) return;
    this.shutdownRequested = true;

    this.logger?.info('SecureYeoman Agent shutting down');

    // First, as requests under way need all of the rest
    if (this.server) await closeServer(this.server);

    // Stop audit forwarder (flush remaining events)
    if (this.auditForwarder) {
      await this.auditForwarder.stop();
    }

    // Cleanup modules in reverse init order
    if (this.a2aManager) {
      await this.a2aManager.cleanup();
    }

    if (this.soulMod) {
      await this.soulMod.cleanup();
    }

    if (this.aiMod) {
      await this.aiMod.cleanup();
    }

    if (this.authMod) {
      await this.authMod.cleanup();
    }

    if (this.securityMod) {
      await this.securityMod.cleanup();
    }

    // Close database pool
    try {
      await closePool();
    } catch {
      // Pool may not have been initialized
    }

    this.logger?.info('SecureYeoman Agent shutdown complete');
  }

  // ── Private Helpers ────────────────────────────────────────────────

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, {
      'Content-Type': 'application/json',
      // A connection kept open would hold up the shutdown.
      ...(this.shutdownRequested && { Connection: 'close' }),
    });
    res.end(JSON.stringify(body));
  }

  private async readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    // Read to the end in any case: whoever still sends does not see an answer.
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    }
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Request body too large');
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
    } catch {
      throw new HttpError(400, 'The body is not JSON');
    }
    if (typeof body !== 'object' || body === null) {
      throw new HttpError(400, 'The body is not a JSON object');
    }
    return body as Record<string, unknown>;
  }

  private getPort(): number {
    return this.config?.gateway.port ?? this.options.port ?? DEFAULT_PORT;
  }

  private getPublicUrl(): string | undefined {
    return (this.options.publicUrl ?? process.env.SECUREYEOMAN_AGENT_URL) || undefined;
  }

  private getPeerId(): string {
    return peerIdOf(this.getPublicUrl(), this.getNodeId(), this.getPort());
  }

  private getNodeId(): string {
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
    if (existsSync('/dev/nvidia0')) return true;
    if (existsSync('/dev/dri/renderD128')) return true;
    return false;
  }

  private getCapabilityTags(): string[] {
    const tags: string[] = ['agent'];

    if (os.arch() === 'arm64') tags.push('arm64');
    if (os.arch() === 'x64') tags.push('x64');
    if (this.detectGpu()) tags.push('gpu');
    if (os.totalmem() > 4 * 1024 * 1024 * 1024) tags.push('high-memory');
    if (os.cpus().length >= 4) tags.push('multi-core');

    const customTags = process.env.SECUREYEOMAN_AGENT_TAGS;
    if (customTags) {
      tags.push(...customTags.split(',').map((t) => t.trim()));
    }

    return tags;
  }
}

// ── Factory ──────────────────────────────────────────────────────────

export async function createAgentRuntime(options?: AgentRuntimeOptions): Promise<AgentRuntime> {
  const runtime = new AgentRuntime(options);
  try {
    await runtime.initialize();
  } catch (err) {
    // What had started already, such as the heartbeat, would keep the process alive.
    await runtime.shutdown();
    throw err;
  }
  return runtime;
}
