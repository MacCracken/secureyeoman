/**
 * CI/CD Inbound Webhook Routes — Phase 90
 *
 * Normalises inbound CI/CD events from GitHub, Jenkins, GitLab, Northflank, Delta,
 * Travis CI, Bitbucket, and Gitea into a canonical CiEvent, verifies platform-specific
 * signatures, and dispatches matching event-triggered workflow definitions.
 *
 * Route: POST /api/v1/webhooks/ci/:provider
 *
 * Signature verification:
 *   GitHub:     X-Hub-Signature-256 — HMAC-SHA256 of body, key = SECUREYEOMAN_WEBHOOK_SECRET
 *   Jenkins:    X-Jenkins-Crumb     — static token match against JENKINS_WEBHOOK_TOKEN
 *   GitLab:     X-Gitlab-Token      — static token match against GITLAB_WEBHOOK_TOKEN
 *   Northflank: X-Northflank-Signature — HMAC-SHA256 of body, key = NORTHFLANK_WEBHOOK_SECRET
 *   Delta:      X-Delta-Signature   — HMAC-SHA256 of body, key = DELTA_WEBHOOK_SECRET
 *   Travis CI:  Travis-CI-Token / Signature — static token match against TRAVIS_WEBHOOK_TOKEN
 *   Bitbucket:  X-Hub-Signature     — HMAC-SHA256 of body, key = BITBUCKET_WEBHOOK_SECRET
 *   Gitea:      X-Gitea-Signature   — HMAC-SHA256 of body, key = GITEA_WEBHOOK_SECRET
 */

import { createHmac } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WorkflowManager } from '../../workflow/workflow-manager.js';
import type { SecureYeoman } from '../../secureyeoman.js';
import { requiresLicense } from '../../licensing/license-guard.js';
import { secureCompare } from '../../utils/crypto.js';
import { getSecret } from '../../config/loader.js';
import type { WebhookEventStore } from './webhook-event-store.js';
import { WebhookDeliveryStorage } from '../webhook-delivery-storage.js';
import {
  header,
  registerWebhook,
  type WebhookRoute,
  type WebhookVerdict,
} from '../webhook-intake.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CiEvent {
  provider:
    'github' | 'jenkins' | 'gitlab' | 'northflank' | 'delta' | 'travis' | 'bitbucket' | 'gitea';
  event: string; // e.g. 'workflow_run.completed', 'build.failed'
  ref: string; // branch/tag
  conclusion: string; // success | failure | cancelled | unknown
  runId: string;
  repoUrl: string;
  logsUrl?: string;
  metadata: Record<string, unknown>;
}

export interface CicdWebhookRoutesOptions {
  workflowManager?: WorkflowManager;
  secureYeoman?: SecureYeoman;
  webhookEventStore?: WebhookEventStore;
  webhookDeliveries?: WebhookRoute['deliveries'];
}

// ─── Normalizers ─────────────────────────────────────────────────────────────

function normalizeGithub(eventHeader: string, body: Record<string, unknown>): CiEvent {
  const action = String(body.action ?? '');
  const event = action ? `${eventHeader}.${action}` : eventHeader;

  const workflow_run = body.workflow_run as Record<string, unknown> | undefined;
  const ref = String(workflow_run?.head_branch ?? body.ref ?? '');
  const conclusion = String(workflow_run?.conclusion ?? 'unknown');
  const runId = String(workflow_run?.id ?? body.id ?? '');
  const repo = body.repository as Record<string, unknown> | undefined;
  const repoUrl = String(repo?.html_url ?? '');
  const logsUrl = String(workflow_run?.html_url ?? '');

  return {
    provider: 'github',
    event,
    ref,
    conclusion,
    runId,
    repoUrl,
    logsUrl: logsUrl || undefined,
    metadata: body,
  };
}

function normalizeJenkins(body: Record<string, unknown>): CiEvent {
  const build = (body.build ?? body) as Record<string, unknown>;
  const phase = String(build.phase ?? 'UNKNOWN');
  const status = String(build.status ?? 'unknown').toLowerCase();
  const event = `build.${phase.toLowerCase()}`;
  const scm = build.scm as Record<string, unknown> | undefined;
  const ref = String(scm?.branch ?? body.ref ?? '');
  const conclusion = status === 'success' ? 'success' : status === 'failure' ? 'failure' : status;
  const runId = String(build.number ?? build.id ?? '');
  const fullUrl = String(build.full_url ?? '');

  return {
    provider: 'jenkins',
    event,
    ref,
    conclusion,
    runId,
    repoUrl: String(body.url ?? ''),
    logsUrl: fullUrl ? `${fullUrl}console` : undefined,
    metadata: body,
  };
}

function normalizeGitlab(eventHeader: string, body: Record<string, unknown>): CiEvent {
  const objectAttributes = (body.object_attributes ?? {}) as Record<string, unknown>;
  const ref = String(objectAttributes.ref ?? body.ref ?? '');
  const status = String(objectAttributes.status ?? 'unknown');
  const conclusion =
    status === 'success'
      ? 'success'
      : status === 'failed'
        ? 'failure'
        : status === 'canceled'
          ? 'cancelled'
          : status;
  const runId = String(objectAttributes.id ?? body.pipeline_id ?? '');
  const project = (body.project ?? {}) as Record<string, unknown>;
  const repoUrl = String(project.web_url ?? '');
  const logsUrl = String(objectAttributes.url ?? '');

  return {
    provider: 'gitlab',
    event: eventHeader.toLowerCase().replace(/ /g, '_'),
    ref,
    conclusion,
    runId,
    repoUrl,
    logsUrl: logsUrl || undefined,
    metadata: body,
  };
}

function normalizeNorthflank(body: Record<string, unknown>): CiEvent {
  const eventType = String(body.type ?? body.event ?? 'build.updated');
  const data = (body.data ?? body) as Record<string, unknown>;
  const status = String(data.status ?? 'unknown');
  const conclusion =
    status === 'SUCCEEDED' ? 'success' : status === 'FAILED' ? 'failure' : status.toLowerCase();

  return {
    provider: 'northflank',
    event: eventType,
    ref: String(data.branch ?? data.ref ?? ''),
    conclusion,
    runId: String(data.id ?? data.buildId ?? ''),
    repoUrl: String(data.serviceUrl ?? ''),
    logsUrl: String(data.logsUrl ?? '') || undefined,
    metadata: body,
  };
}

function normalizeDelta(eventHeader: string, body: Record<string, unknown>): CiEvent {
  const event = eventHeader; // push, tag_create, tag_delete, pull_request, pull_request_review

  // Pipeline run payload
  const pipeline = body.pipeline as Record<string, unknown> | undefined;
  const ref = String(body.ref ?? body.ref_name ?? pipeline?.commit_ref ?? '');
  const status = String(pipeline?.status ?? body.conclusion ?? 'unknown');
  const conclusion =
    status === 'passed'
      ? 'success'
      : status === 'failed'
        ? 'failure'
        : status === 'cancelled'
          ? 'cancelled'
          : status;
  const runId = String(pipeline?.id ?? body.run_id ?? '');
  const repoOwner = String(body.repo_owner ?? '');
  const repoName = String(body.repo_name ?? '');

  return {
    provider: 'delta',
    event,
    ref,
    conclusion,
    runId,
    repoUrl: repoOwner && repoName ? `delta://${repoOwner}/${repoName}` : '',
    logsUrl: undefined,
    metadata: body,
  };
}

function normalizeTravis(body: Record<string, unknown>): CiEvent {
  const event = String(body.type ?? 'build');
  const ref = String(body.branch ?? '');
  const statusMessage = String(body.status_message ?? 'unknown');
  const conclusionMap: Record<string, string> = {
    Passed: 'success',
    Fixed: 'success',
    Broken: 'failure',
    Failed: 'failure',
    Errored: 'failure',
    'Still Failing': 'failure',
    Canceled: 'cancelled',
  };
  const conclusion = conclusionMap[statusMessage] ?? 'unknown';
  const runId = String(body.id ?? body.number ?? '');
  const repository = body.repository as Record<string, unknown> | undefined;
  const repoUrl = String(repository?.url ?? body.build_url ?? '');
  const logsUrl = String(body.build_url ?? '') || undefined;

  return {
    provider: 'travis',
    event,
    ref,
    conclusion,
    runId,
    repoUrl,
    logsUrl,
    metadata: body,
  };
}

function normalizeBitbucket(eventHeader: string, body: Record<string, unknown>): CiEvent {
  const event = eventHeader.replace(/:/g, '.'); // e.g. repo:push → repo.push
  const changes = (body.push as Record<string, unknown>)?.changes as
    Record<string, unknown>[] | undefined;
  const refChanges = body.refChanges as Record<string, unknown>[] | undefined;
  const ref = changes?.[0]?.new
    ? String((changes[0].new as Record<string, unknown>).name ?? '')
    : String(refChanges?.[0]?.refId ?? '');
  const buildStatus = body.commit_status as Record<string, unknown> | undefined;
  const pipelineState = (body.pipeline as Record<string, unknown>)?.state as
    Record<string, unknown> | undefined;
  const stateResult = pipelineState?.result as Record<string, unknown> | undefined;
  const stateName = String(
    stateResult?.name ?? pipelineState?.name ?? buildStatus?.state ?? 'unknown'
  ).toUpperCase();
  const conclusionMap: Record<string, string> = {
    SUCCESSFUL: 'success',
    PASSED: 'success',
    FAILED: 'failure',
    STOPPED: 'cancelled',
    INPROGRESS: 'unknown',
  };
  const conclusion = conclusionMap[stateName] ?? 'unknown';
  const pipeline = body.pipeline as Record<string, unknown> | undefined;
  const runId = String(pipeline?.uuid ?? buildStatus?.key ?? '');
  const repository = body.repository as Record<string, unknown> | undefined;
  const links = repository?.links as Record<string, unknown> | undefined;
  const htmlLink = links?.html as Record<string, unknown> | undefined;
  const repoUrl = String(htmlLink?.href ?? repository?.full_name ?? '');

  return {
    provider: 'bitbucket',
    event,
    ref,
    conclusion,
    runId,
    repoUrl,
    logsUrl: undefined,
    metadata: body,
  };
}

function normalizeGitea(eventHeader: string, body: Record<string, unknown>): CiEvent {
  const event = eventHeader; // e.g. push, pull_request, workflow_run
  const ref = String(body.ref ?? '');
  const workflowRun = body.workflow_run as Record<string, unknown> | undefined;
  const action = body.action as string | undefined;
  const statusStr = String(
    workflowRun?.status ?? workflowRun?.conclusion ?? action ?? 'unknown'
  ).toLowerCase();
  const conclusionMap: Record<string, string> = {
    success: 'success',
    completed: 'success',
    failure: 'failure',
    failed: 'failure',
    cancelled: 'cancelled',
    canceled: 'cancelled',
    queued: 'unknown',
    in_progress: 'unknown',
    running: 'unknown',
  };
  const conclusion = conclusionMap[statusStr] ?? 'unknown';
  const runId = String(workflowRun?.id ?? body.after ?? '');
  const repository = body.repository as Record<string, unknown> | undefined;
  const repoUrl = String(repository?.html_url ?? '');
  const logsUrl = workflowRun ? String(workflowRun.html_url ?? '') : undefined;

  return {
    provider: 'gitea',
    event,
    ref,
    conclusion,
    runId,
    repoUrl,
    logsUrl: logsUrl || undefined,
    metadata: body,
  };
}

// ─── Providers ────────────────────────────────────────────────────────────────

interface CiProvider {
  name: string;
  /** Where the secret is configured. */
  secret: string;
  /** The header(s) with the proof: an HMAC-SHA256 of the body, or the secret itself. */
  proof: string[];
  kind: 'signature' | 'token';
  /** What stands before the signature. */
  prefix?: string;
  normalize(request: FastifyRequest, body: Record<string, unknown>): CiEvent;
}

const PROVIDERS = new Map<string, CiProvider>([
  [
    'github',
    {
      name: 'GitHub',
      secret: 'SECUREYEOMAN_WEBHOOK_SECRET',
      proof: ['x-hub-signature-256'],
      kind: 'signature',
      prefix: 'sha256=',
      normalize: (request, body) =>
        normalizeGithub(header(request, 'x-github-event') || 'push', body),
    },
  ],
  [
    'jenkins',
    {
      name: 'Jenkins',
      secret: 'JENKINS_WEBHOOK_TOKEN',
      proof: ['x-jenkins-crumb'],
      kind: 'token',
      normalize: (_request, body) => normalizeJenkins(body),
    },
  ],
  [
    'gitlab',
    {
      name: 'GitLab',
      secret: 'GITLAB_WEBHOOK_TOKEN',
      proof: ['x-gitlab-token'],
      kind: 'token',
      normalize: (request, body) =>
        normalizeGitlab(header(request, 'x-gitlab-event') || 'Pipeline Hook', body),
    },
  ],
  [
    'northflank',
    {
      name: 'Northflank',
      secret: 'NORTHFLANK_WEBHOOK_SECRET',
      proof: ['x-northflank-signature'],
      kind: 'signature',
      normalize: (_request, body) => normalizeNorthflank(body),
    },
  ],
  [
    'delta',
    {
      name: 'Delta',
      secret: 'DELTA_WEBHOOK_SECRET',
      proof: ['x-delta-signature'],
      kind: 'signature',
      normalize: (request, body) =>
        normalizeDelta(header(request, 'x-delta-event') || 'push', body),
    },
  ],
  [
    'travis',
    {
      name: 'Travis CI',
      secret: 'TRAVIS_WEBHOOK_TOKEN',
      proof: ['travis-ci-token', 'signature'],
      kind: 'token',
      normalize: (_request, body) => normalizeTravis(body),
    },
  ],
  [
    'bitbucket',
    {
      name: 'Bitbucket',
      secret: 'BITBUCKET_WEBHOOK_SECRET',
      proof: ['x-hub-signature'],
      kind: 'signature',
      prefix: 'sha256=',
      normalize: (request, body) =>
        normalizeBitbucket(header(request, 'x-event-key') || 'repo:push', body),
    },
  ],
  [
    'gitea',
    {
      name: 'Gitea',
      secret: 'GITEA_WEBHOOK_SECRET',
      proof: ['x-gitea-signature'],
      kind: 'signature',
      normalize: (request, body) =>
        normalizeGitea(header(request, 'x-gitea-event') || 'push', body),
    },
  ],
]);

function providerOf(request: FastifyRequest): CiProvider | undefined {
  return PROVIDERS.get((request.params as { provider: string }).provider);
}

function verifyDelivery(request: FastifyRequest, received: Buffer): WebhookVerdict {
  const provider = providerOf(request);
  if (!provider) {
    const { provider: name } = request.params as { provider: string };
    return { status: 400, message: `Unknown CI provider: ${name}` };
  }
  const { name, kind, prefix = '' } = provider;
  const secret = getSecret(provider.secret);
  if (!secret) {
    const what = kind === 'token' ? 'token' : 'secret';
    return {
      status: 503,
      message: `${name} webhook ${what} not configured (${provider.secret})`,
    };
  }
  const expected =
    kind === 'token'
      ? secret
      : prefix + createHmac('sha256', secret).update(received).digest('hex');
  const proof = provider.proof.map((h) => header(request, h)).find(Boolean) ?? '';
  return secureCompare(expected, proof)
    ? 'genuine'
    : { status: 401, message: `Invalid ${name} webhook ${kind}` };
}

// ─── Route Registration ───────────────────────────────────────────────────────

export function registerCicdWebhookRoutes(
  app: FastifyInstance,
  opts: CicdWebhookRoutesOptions = {}
): void {
  const {
    workflowManager,
    secureYeoman,
    webhookEventStore,
    webhookDeliveries = new WebhookDeliveryStorage(),
  } = opts;

  const cicdPreHandlers = secureYeoman
    ? [requiresLicense('cicd_integration', () => secureYeoman.getLicenseManager())]
    : [];

  // POST /api/v1/webhooks/ci/:provider
  registerWebhook(app, {
    url: '/api/v1/webhooks/ci/:provider',
    preHandler: cicdPreHandlers,
    deliveries: webhookDeliveries,
    verify: verifyDelivery,
    handle: async (request, body) => {
      const { provider } = request.params as { provider: string };
      const ciEvent = providerOf(request)!.normalize(request, body);

      // Store the event in the timeline
      if (webhookEventStore) {
        webhookEventStore.add({
          provider: ciEvent.provider,
          event: ciEvent.event,
          ref: ciEvent.ref,
          conclusion: ciEvent.conclusion,
          runId: ciEvent.runId,
          repoUrl: ciEvent.repoUrl,
          logsUrl: ciEvent.logsUrl,
          metadata: ciEvent.metadata,
        });
      }

      // Dispatch matching event-triggered workflows
      if (workflowManager) {
        try {
          const { definitions } = await workflowManager.listDefinitions({ limit: 500 });
          const matching = definitions.filter(
            (def) =>
              def.isEnabled &&
              def.triggers.some((t) => t.type === 'event' && t.config.event === ciEvent.event)
          );
          for (const def of matching) {
            workflowManager.triggerRun(def.id, { ciEvent }, `webhook:${provider}`).catch(() => {
              // fire-and-forget; errors logged by engine
            });
          }
        } catch {
          // Non-fatal — webhook ack should not depend on workflow dispatch
        }
      }

      return { received: true, provider, event: ciEvent.event };
    },
  });
}
