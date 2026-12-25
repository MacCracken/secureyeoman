/**
 * FederationManager — manages peer instances, health checks, federated knowledge/marketplace, and personality bundles.
 */

import { z } from 'zod';
import { PersonalityCreateSchema, type PersonalityCreate } from '@secureyeoman/shared';
import type { BrainManager } from '../brain/manager.js';
import { uuidv7 } from '../utils/crypto.js';
import { errorToString } from '../utils/errors.js';
import {
  encryptSecret,
  decryptSecret,
  hashSecret,
  encryptBundle,
  decryptBundle,
} from './federation-crypto.js';
import type { FederationStorage, FederationPeer } from './federation-storage.js';
import type { SecureLogger } from '../logging/logger.js';

// SSRF-guard: block private/loopback ranges
const BLOCKED_HOSTS =
  /^(localhost|127\.\d+\.\d+\.\d+|::1|0\.0\.0\.0|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|fc00:|fe80:)/i;

function assertSafeUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Federation peer URL must use http or https');
  }
  if (BLOCKED_HOSTS.test(parsed.hostname)) {
    throw new Error('Federation peer URL points to a private/loopback address (SSRF guard)');
  }
  return parsed;
}

const KNOWLEDGE_PAGE = 500;
const MAX_BUNDLED_KNOWLEDGE = 500;

const BundledKnowledgeSchema = z.object({
  topic: z.string().min(1),
  content: z.string().min(1),
  source: z.string(),
  confidence: z.number().min(0).max(1),
});
type BundledKnowledge = z.infer<typeof BundledKnowledgeSchema>;

export interface FederationManagerOptions {
  storage: FederationStorage;
  masterSecret: string;
  logger: SecureLogger;
  brainManager?: Pick<BrainManager, 'queryKnowledge' | 'learn'>;
  marketplaceManager?: {
    search(query?: string, opts?: { origin?: string; limit?: number }): Promise<unknown[]>;
    getSkill(id: string): Promise<unknown | null>;
    publish(data: unknown): Promise<unknown>;
    install(id: string, personalityId?: string): Promise<boolean>;
  };
  soulManager?: {
    getPersonality(id: string): Promise<unknown>;
    createPersonality(data: unknown): Promise<unknown>;
  };
}

/**
 * A personality of another installation as it may be created here: with its character, but
 * with no more rights than a new one has. Which tools, servers and data it gets, and which
 * checks it is spared, is for the administrator of this installation to say.
 */
function withoutRights(personality: { body?: Record<string, any> }): PersonalityCreate {
  const body = personality.body ?? {};
  // The older list limits it as well, and without any list it could use every integration
  const integrations = new Set([
    ...(body.integrationAccess ?? []).map((access: { id: string }) => access.id),
    ...(body.selectedIntegrations ?? []),
  ]);
  const parsed = PersonalityCreateSchema.safeParse({
    ...personality,
    // Proactive work, which it would start by itself
    brainConfig: undefined,
    body: {
      ...body,
      capabilities: [],
      creationConfig: {},
      mcpFeatures: {},
      selectedServers: [],
      selectedIntegrations: [],
      omnipresentMind: false,
      integrationAccess: [...integrations].map((id) => ({ id, mode: 'suggest' })),
      // Settings that take a protection away. What makes one stricter is kept.
      resourcePolicy: body.resourcePolicy && { ...body.resourcePolicy, rateLimitConfig: undefined },
      contentGuardrails: body.contentGuardrails && {
        ...body.contentGuardrails,
        piiMode: undefined,
      },
      guardrailPipeline: undefined,
      strictSystemPromptConfidentiality: body.strictSystemPromptConfidentiality || undefined,
    },
  });
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`The bundle holds no valid personality: ${problems.join('; ')}`);
  }
  return parsed.data;
}

export class FederationManager {
  private readonly storage: FederationStorage;
  private readonly masterSecret: string;
  private readonly logger: SecureLogger;
  private readonly brainManager: FederationManagerOptions['brainManager'];
  private readonly marketplaceManager: FederationManagerOptions['marketplaceManager'];
  private readonly soulManager: FederationManagerOptions['soulManager'];
  private healthTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: FederationManagerOptions) {
    this.storage = opts.storage;
    this.masterSecret = opts.masterSecret;
    this.logger = opts.logger;
    this.brainManager = opts.brainManager;
    this.marketplaceManager = opts.marketplaceManager;
    this.soulManager = opts.soulManager;
  }

  startHealthCycle(intervalMs = 60_000): void {
    if (this.healthTimer) return;
    this.healthTimer = setInterval(() => {
      void this.runHealthCycle();
    }, intervalMs);
  }

  stopHealthCycle(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }

  async addPeer(url: string, name: string, sharedSecret: string): Promise<FederationPeer> {
    assertSafeUrl(url);

    const secretHash = hashSecret(sharedSecret);
    const secretEnc = encryptSecret(sharedSecret, this.masterSecret);

    const peer = await this.storage.create({
      id: uuidv7(),
      name,
      url,
      sharedSecretHash: secretHash,
      sharedSecretEnc: secretEnc,
      status: 'unknown',
      features: { knowledge: true, marketplace: true, personalities: false },
      lastSeen: null,
    });

    // Fire-and-forget health check
    void this.checkHealth(peer.id).catch((e: unknown) => {
      this.logger.debug({ peerId: peer.id, error: String(e) }, 'Initial peer health check failed');
    });

    return peer;
  }

  async removePeer(id: string): Promise<void> {
    await this.storage.delete(id);
  }

  async listPeers(): Promise<Omit<FederationPeer, 'sharedSecretEnc'>[]> {
    const peers = await this.storage.list();
    return peers.map(({ sharedSecretEnc: _enc, ...rest }) => rest);
  }

  async checkHealth(peerId: string): Promise<'online' | 'offline'> {
    const peer = await this.storage.findById(peerId);
    if (!peer) throw new Error(`Unknown peer: ${peerId}`);

    let rawSecret: string;
    try {
      rawSecret = decryptSecret(peer.sharedSecretEnc, this.masterSecret);
    } catch (err) {
      this.logger.error({ peerId, err }, 'Failed to decrypt federation peer secret');
      return 'offline';
    }

    let status: 'online' | 'offline';
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => {
        controller.abort();
      }, 5_000);
      const res = await fetch(`${peer.url}/health/ready`, {
        headers: { Authorization: `Bearer ${rawSecret}` },
        signal: controller.signal,
      });
      clearTimeout(timeout);
      status = res.ok ? 'online' : 'offline';
    } catch {
      status = 'offline';
    }

    await this.storage.updateStatus(peerId, status, status === 'online' ? new Date() : undefined);
    await this.storage.logSync({
      peerId,
      type: 'health_check',
      status: status === 'online' ? 'success' : 'error',
      metadata: {},
    });
    return status;
  }

  async runHealthCycle(): Promise<void> {
    const peers = await this.storage.list();
    const settled = await Promise.allSettled(peers.map((p) => this.checkHealth(p.id)));
    for (const result of settled) {
      if (result.status === 'rejected') {
        this.logger.warn(
          { error: result.reason instanceof Error ? result.reason.message : String(result.reason) },
          'Federation health check rejected'
        );
      }
    }
  }

  private async fetchPeer(
    peerId: string,
    path: string,
    query?: Record<string, string>
  ): Promise<unknown> {
    const peer = await this.storage.findById(peerId);
    if (!peer) throw new Error(`Unknown peer: ${peerId}`);

    const rawSecret = decryptSecret(peer.sharedSecretEnc, this.masterSecret);
    const url = new URL(`${peer.url}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
    }, 15_000);
    try {
      const res = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${rawSecret}` },
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (!res.ok) throw new Error(`Peer ${peerId} responded ${res.status}`);
      return await res.json();
    } catch (err) {
      clearTimeout(timeout);
      throw err;
    }
  }

  async searchKnowledge(
    peerId: string,
    query: string,
    opts?: { limit?: number }
  ): Promise<unknown[]> {
    const params: Record<string, string> = { q: query };
    if (opts?.limit) params.limit = String(opts.limit);

    let result: unknown;
    let syncStatus: 'success' | 'error' = 'success';
    try {
      result = await this.fetchPeer(peerId, '/api/v1/federation/knowledge/search', params);
    } catch (err) {
      syncStatus = 'error';
      await this.storage.logSync({
        peerId,
        type: 'knowledge_search',
        status: syncStatus,
        metadata: { query, error: String(err) },
      });
      throw err;
    }
    await this.storage.logSync({
      peerId,
      type: 'knowledge_search',
      status: syncStatus,
      metadata: { query },
    });
    return Array.isArray((result as any)?.entries) ? (result as any).entries : [];
  }

  async listPeerMarketplace(peerId: string, query?: string): Promise<unknown[]> {
    const params: Record<string, string> = {};
    if (query) params.query = query;
    const result = await this.fetchPeer(peerId, '/api/v1/federation/marketplace', params);
    return Array.isArray((result as any)?.skills) ? (result as any).skills : [];
  }

  async installSkillFromPeer(
    peerId: string,
    skillId: string,
    personalityId?: string
  ): Promise<void> {
    if (!this.marketplaceManager) throw new Error('Marketplace manager not available');

    let skill: unknown;
    let syncStatus: 'success' | 'error' = 'success';
    try {
      skill = await this.fetchPeer(peerId, `/api/v1/federation/marketplace/${skillId}`);
    } catch (err) {
      syncStatus = 'error';
      await this.storage.logSync({
        peerId,
        type: 'skill_install',
        status: syncStatus,
        metadata: { skillId, error: String(err) },
      });
      throw err;
    }

    try {
      await this.marketplaceManager.publish(skill);
      await this.marketplaceManager.install((skill as any).id ?? skillId, personalityId);
    } catch (err) {
      syncStatus = 'error';
      await this.storage.logSync({
        peerId,
        type: 'skill_install',
        status: syncStatus,
        metadata: { skillId, error: String(err) },
      });
      throw err;
    }

    await this.storage.logSync({
      peerId,
      type: 'skill_install',
      status: syncStatus,
      metadata: { skillId },
    });
  }

  async exportPersonalityBundle(personalityId: string, passphrase: string): Promise<Buffer> {
    if (!this.soulManager) throw new Error('Soul manager not available');
    if (!this.brainManager) throw new Error('Brain manager not available');

    const personality = await this.soulManager.getPersonality(personalityId);
    if (!personality) throw new Error(`Personality not found: ${personalityId}`);

    const knowledgeEntries = await this.knowledgeOf(this.brainManager, personalityId);

    const bundle = {
      version: '1',
      exportedAt: new Date().toISOString(),
      personality,
      skills: [],
      knowledgeEntries,
    };

    const encrypted = encryptBundle(bundle, passphrase);
    return Buffer.from(encrypted, 'utf8');
  }

  /** What the personality knows, the surest first: its own entries and the shared ones. */
  private async knowledgeOf(
    brain: Pick<BrainManager, 'queryKnowledge'>,
    personalityId: string
  ): Promise<BundledKnowledge[]> {
    const found: BundledKnowledge[] = [];
    for (let offset = 0; ; offset += KNOWLEDGE_PAGE) {
      const page = await brain.queryKnowledge({ limit: KNOWLEDGE_PAGE, offset, personalityId });
      for (const { topic, content, source, confidence, personalityId: owner } of page) {
        // While the active personality is omnipresent, the brain answers with everybody's
        if (owner !== null && owner !== personalityId) continue;
        // Every installation writes these itself
        if (source === 'base-knowledge') continue;
        found.push({ topic, content, source, confidence });
        if (found.length === MAX_BUNDLED_KNOWLEDGE) return found;
      }
      if (page.length < KNOWLEDGE_PAGE) return found;
    }
  }

  async importPersonalityBundle(
    encryptedBundle: Buffer,
    passphrase: string,
    opts?: { nameOverride?: string }
  ): Promise<unknown> {
    if (!this.soulManager) throw new Error('Soul manager not available');

    let bundle: any;
    try {
      bundle = decryptBundle(encryptedBundle.toString('utf8'), passphrase);
    } catch {
      throw new Error('Failed to decrypt personality bundle — wrong passphrase or corrupted file');
    }

    if (bundle?.version !== '1') {
      throw new Error(`Unsupported bundle version: ${bundle?.version}`);
    }

    const { personality, knowledgeEntries } = bundle;

    const sanitized = withoutRights({
      ...personality,
      name: opts?.nameOverride ?? personality?.name,
    });

    const created = await this.soulManager.createPersonality(sanitized);
    const { id } = created as { id: string };
    const knowledgeCount = await this.learnBundled(knowledgeEntries, id);

    await this.storage
      .logSync({
        peerId: 'local',
        type: 'personality_import',
        status: 'success',
        metadata: { personalityName: sanitized.name, knowledgeCount },
      })
      .catch((e: unknown) => {
        this.logger.debug({ error: String(e) }, 'Federation sync log failed');
      });

    return created;
  }

  /**
   * Gives a new personality the knowledge of its bundle and returns how many entries it got.
   * The personality exists by then, so a full or switched off brain does not undo the import.
   */
  private async learnBundled(entries: unknown, personalityId: string): Promise<number> {
    const known = z.array(z.unknown()).max(MAX_BUNDLED_KNOWLEDGE).safeParse(entries);
    if (!this.brainManager || !known.success) return 0;
    let learned = 0;
    let refused: unknown;
    for (const entry of known.data) {
      // Bundles up to 0.5.5 hold search hits, which have no topic
      const { success, data } = BundledKnowledgeSchema.safeParse(entry);
      if (!success) continue;
      try {
        await this.brainManager.learn(
          data.topic,
          data.content,
          data.source,
          data.confidence,
          personalityId
        );
        learned++;
      } catch (error) {
        refused ??= error;
      }
    }
    if (refused !== undefined) {
      this.logger.warn(
        { personalityId, learned, of: known.data.length, error: errorToString(refused) },
        'Not all knowledge of the personality bundle was imported'
      );
    }
    return learned;
  }

  // Called by peer-incoming routes to validate the shared secret
  async validateIncomingSecret(rawSecret: string): Promise<FederationPeer | null> {
    const hash = hashSecret(rawSecret);
    return this.storage.findBySharedSecretHash(hash);
  }
}
