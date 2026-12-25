/**
 * GitLab CI Tools — list, trigger, and monitor GitLab CI/CD pipelines.
 *
 * Requires MCP_EXPOSE_GITLAB_CI=true and GITLAB_TOKEN (Personal Access Token);
 * GITLAB_URL for a GitLab of your own.
 * Auth: PRIVATE-TOKEN header.
 *
 * Phase 90: CI/CD Integration
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpServiceConfig } from '@secureyeoman/shared';
import type { ToolMiddleware } from './index.js';
import {
  wrapToolHandler,
  jsonResponse,
  errorResponse,
  checkHttpOk,
  textResponse,
  pathSegment,
} from './tool-utils.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

/** GitLab takes `group/repo` as one encoded segment. Older callers encoded it themselves. */
function projectPath(projectId: string): string {
  return `/api/v4/projects/${pathSegment(projectId.replace(/%2F/gi, '/'))}`;
}

function gitlabHeaders(config: McpServiceConfig): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.gitlabToken) headers['PRIVATE-TOKEN'] = config.gitlabToken;
  return headers;
}

async function gitlabFetch(
  config: McpServiceConfig,
  path: string,
  options: RequestInit = {}
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const base = (config.gitlabUrl ?? 'https://gitlab.com').replace(/\/$/, '');
  const url = path.startsWith('http') ? path : `${base}${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      ...gitlabHeaders(config),
      ...(options.headers as Record<string, string> | undefined),
    },
    signal: AbortSignal.timeout(30_000),
  });
  let body: unknown;
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('application/json')) {
    body = await res.json();
  } else {
    body = await res.text();
  }
  return { ok: res.ok, status: res.status, body };
}

const GITLAB_DISABLED_MSG =
  'GitLab CI tools are disabled. Set MCP_EXPOSE_GITLAB_CI=true and GITLAB_TOKEN to enable them.';

// ─── Tool Registration ───────────────────────────────────────────────────────

export function registerGitlabCiTools(
  server: McpServer,
  config: McpServiceConfig,
  middleware: ToolMiddleware
): void {
  // ── gitlab_list_pipelines ─────────────────────────────────────────────────
  server.tool(
    'gitlab_list_pipelines',
    'List recent CI/CD pipelines for a GitLab project',
    {
      projectId: z
        .string()
        .min(1)
        .describe('GitLab project ID (numeric) or path (e.g. group/repo)'),
      ref: z.string().default('').describe('Filter by branch or tag (empty = all)'),
      status: z
        .enum([
          'created',
          'waiting_for_resource',
          'preparing',
          'pending',
          'running',
          'success',
          'failed',
          'canceled',
          'skipped',
          'manual',
          'scheduled',
          '',
        ])
        .default('')
        .describe('Filter by pipeline status (empty = all)'),
      perPage: z.number().int().min(1).max(100).default(20).describe('Pipelines to return'),
    },
    wrapToolHandler(
      'gitlab_list_pipelines',
      middleware,
      async ({ projectId, ref, status, perPage }) => {
        if (!config.exposeGitlabCi) return errorResponse(GITLAB_DISABLED_MSG);
        const params = new URLSearchParams({ per_page: String(perPage) });
        if (ref) params.set('ref', ref);
        if (status) params.set('status', status);
        const result = await gitlabFetch(config, `${projectPath(projectId)}/pipelines?${params}`);
        return checkHttpOk(result, 'GitLab API error') ?? jsonResponse(result.body);
      }
    )
  );

  // ── gitlab_trigger_pipeline ───────────────────────────────────────────────
  server.tool(
    'gitlab_trigger_pipeline',
    'Trigger a new GitLab CI/CD pipeline on a specified ref',
    {
      projectId: z.string().min(1).describe('GitLab project ID or path (e.g. group/repo)'),
      ref: z.string().min(1).describe('Branch, tag, or commit SHA to run the pipeline on'),
      variables: z
        .array(z.object({ key: z.string(), value: z.string() }))
        .default([])
        .describe('Pipeline variables as [{key, value}] pairs'),
    },
    wrapToolHandler(
      'gitlab_trigger_pipeline',
      middleware,
      async ({ projectId, ref, variables }) => {
        if (!config.exposeGitlabCi) return errorResponse(GITLAB_DISABLED_MSG);
        const result = await gitlabFetch(config, `${projectPath(projectId)}/pipeline`, {
          method: 'POST',
          body: JSON.stringify({ ref, variables }),
        });
        return checkHttpOk(result, 'GitLab API error') ?? jsonResponse(result.body);
      }
    )
  );

  // ── gitlab_get_pipeline ───────────────────────────────────────────────────
  server.tool(
    'gitlab_get_pipeline',
    'Get details and status of a specific GitLab CI/CD pipeline',
    {
      projectId: z.string().min(1).describe('GitLab project ID or path (e.g. group/repo)'),
      pipelineId: z.number().int().positive().describe('Pipeline ID'),
    },
    wrapToolHandler('gitlab_get_pipeline', middleware, async ({ projectId, pipelineId }) => {
      if (!config.exposeGitlabCi) return errorResponse(GITLAB_DISABLED_MSG);
      const result = await gitlabFetch(config, `${projectPath(projectId)}/pipelines/${pipelineId}`);
      return checkHttpOk(result, 'GitLab API error') ?? jsonResponse(result.body);
    })
  );

  // ── gitlab_get_job_log ────────────────────────────────────────────────────
  server.tool(
    'gitlab_get_job_log',
    'Get the log (trace) output for a specific GitLab CI job',
    {
      projectId: z.string().min(1).describe('GitLab project ID or path (e.g. group/repo)'),
      jobId: z.number().int().positive().describe('Job ID'),
    },
    wrapToolHandler('gitlab_get_job_log', middleware, async ({ projectId, jobId }) => {
      if (!config.exposeGitlabCi) return errorResponse(GITLAB_DISABLED_MSG);
      const result = await gitlabFetch(config, `${projectPath(projectId)}/jobs/${jobId}/trace`);
      return checkHttpOk(result, 'GitLab API error') ?? textResponse(String(result.body));
    })
  );

  // ── gitlab_cancel_pipeline ────────────────────────────────────────────────
  server.tool(
    'gitlab_cancel_pipeline',
    'Cancel a running GitLab CI/CD pipeline',
    {
      projectId: z.string().min(1).describe('GitLab project ID or path (e.g. group/repo)'),
      pipelineId: z.number().int().positive().describe('Pipeline ID to cancel'),
    },
    wrapToolHandler('gitlab_cancel_pipeline', middleware, async ({ projectId, pipelineId }) => {
      if (!config.exposeGitlabCi) return errorResponse(GITLAB_DISABLED_MSG);
      const result = await gitlabFetch(
        config,
        `${projectPath(projectId)}/pipelines/${pipelineId}/cancel`,
        { method: 'POST' }
      );
      return checkHttpOk(result, 'GitLab API error') ?? jsonResponse(result.body);
    })
  );
}
