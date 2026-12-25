/**
 * Training MCP Tools — Phases 131–133
 *
 * Advanced training (DPO/RLHF, hyperparam search, checkpoints),
 * inference optimization (batch, cache, warmup),
 * and continual learning (dataset refresh, drift, online updates).
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CoreApiClient } from '../core-client.js';
import type { ToolMiddleware } from './index.js';
import { jsonResponse, pathSegment, registerApiProxyTool, wrapToolHandler } from './tool-utils.js';

const SEARCHES = '/api/v1/training/hyperparam/searches';

/** Every setting that the trials of a hyperparameter search take, with the same schema. */
function trialSettings<T extends z.ZodType>(value: T) {
  return {
    loraRank: value.optional(),
    loraAlpha: value.optional(),
    batchSize: value.optional(),
    epochs: value.optional(),
    learningRate: value.optional(),
    warmupSteps: value.optional(),
    checkpointSteps: value.optional(),
  };
}

export function registerTrainingTools(
  server: McpServer,
  client: CoreApiClient,
  middleware: ToolMiddleware
): void {
  // ── Phase 131: Advanced Training ──────────────────────────────────

  registerApiProxyTool(server, client, middleware, {
    name: 'training_start_dpo',
    description: 'Start a DPO (Direct Preference Optimization) training job using preference pairs',
    method: 'post',
    inputSchema: {
      name: z.string().describe('Job name'),
      baseModel: z.string().describe('Base model to fine-tune'),
      adapterName: z.string().describe('Output adapter name'),
      datasetPath: z.string().describe('Path to preference JSONL'),
      numGpus: z.number().int().min(1).optional().describe('Number of GPUs (default 1)'),
      learningRate: z.number().optional().describe('Learning rate'),
    },
    buildPath: () => '/api/v1/training/finetune/jobs',
    buildBody: (args) => ({ ...args, trainingMethod: 'dpo' }),
  });

  registerApiProxyTool(server, client, middleware, {
    name: 'training_start_rlhf',
    description: 'Start an RLHF training job using PPO with a reward model',
    method: 'post',
    inputSchema: {
      name: z.string().describe('Job name'),
      baseModel: z.string().describe('Base model to fine-tune'),
      adapterName: z.string().describe('Output adapter name'),
      datasetPath: z.string().describe('Path to training data'),
      rewardModelPath: z.string().describe('Path to reward model'),
      numGpus: z.number().int().min(1).optional().describe('Number of GPUs (default 1)'),
    },
    buildPath: () => '/api/v1/training/finetune/jobs',
    buildBody: (args) => ({ ...args, trainingMethod: 'rlhf' }),
  });

  server.registerTool(
    'training_hyperparam_search',
    {
      description:
        'Create and start a hyperparameter search (grid or random) across training configurations. ' +
        'Each trial is a fine-tuning job; the one with the lowest eval loss wins',
      inputSchema: {
        name: z.string().describe('Search name'),
        baseConfig: z
          .strictObject({
            baseModel: z.string().describe('Base model to fine-tune'),
            datasetPath: z.string().describe('Path to training data'),
            ...trialSettings(z.number()),
          })
          .describe('Settings that all trials share'),
        paramSpace: z
          .strictObject(trialSettings(z.array(z.number()).min(1)))
          .refine((space) => Object.keys(space).length > 0, 'Name at least one setting to vary')
          .describe('Values to try per setting, e.g. {"learningRate": [0.0001, 0.0002]}'),
        searchStrategy: z.enum(['grid', 'random']).describe('Search strategy'),
        maxTrials: z.number().int().min(1).optional().describe('Maximum trials (default 10)'),
      },
    },
    wrapToolHandler('training_hyperparam_search', middleware, async (args) => {
      const search = await client.post<{ id: string }>(SEARCHES, args);
      await client.post(`${SEARCHES}/${pathSegment(search.id)}/start`);
      return jsonResponse({ ...search, status: 'running' });
    })
  );

  registerApiProxyTool(server, client, middleware, {
    name: 'training_list_checkpoints',
    description: 'List checkpoints for a fine-tuning job with step numbers and loss values',
    inputSchema: {
      jobId: z.string().describe('Fine-tune job ID'),
    },
    buildPath: (args) => `/api/v1/training/finetune/jobs/${pathSegment(args.jobId)}/checkpoints`,
  });

  registerApiProxyTool(server, client, middleware, {
    name: 'training_resume_from_checkpoint',
    description: 'Resume a training job from a specific checkpoint',
    method: 'post',
    inputSchema: {
      jobId: z.string().describe('Original job ID to resume from'),
      checkpointPath: z.string().optional().describe('Path to checkpoint'),
    },
    buildPath: (args) => `/api/v1/training/finetune/jobs/${pathSegment(args.jobId)}/resume`,
    buildBody: (args) => ({ checkpointPath: args.checkpointPath }),
  });

  // ── Phase 132: Inference Optimization ─────────────────────────────

  registerApiProxyTool(server, client, middleware, {
    name: 'ai_batch_inference',
    description: 'Submit a batch of prompts for parallel inference processing',
    method: 'post',
    inputSchema: {
      name: z.string().optional().describe('Batch job name'),
      prompts: z
        .array(
          z.object({
            id: z.string().describe('Your id for the prompt; its result carries it'),
            prompt: z.string(),
            systemPrompt: z.string().optional(),
          })
        )
        .min(1)
        .max(10_000)
        .describe('Prompts to run'),
      concurrency: z.number().int().min(1).optional().describe('Max parallel requests (default 5)'),
    },
    buildPath: () => '/api/v1/ai/batch',
  });

  registerApiProxyTool(server, client, middleware, {
    name: 'ai_batch_status',
    description: 'Get status and results of a batch inference job',
    inputSchema: {
      id: z.string().describe('Batch job ID'),
    },
    buildPath: (args) => `/api/v1/ai/batch/${pathSegment(args.id)}`,
  });

  registerApiProxyTool(server, client, middleware, {
    name: 'ai_cache_stats',
    description: 'Get LRU and semantic cache statistics including hit rates',
    inputSchema: {},
    buildPath: () => '/api/v1/ai/cache/stats',
  });

  registerApiProxyTool(server, client, middleware, {
    name: 'ai_warmup_model',
    description: 'Warm the KV cache for an Ollama model to reduce first-response latency',
    method: 'post',
    inputSchema: {
      model: z.string().describe('Model name to warm up'),
      systemPrompt: z.string().optional().describe('System prompt to pre-load'),
    },
    buildPath: () => '/api/v1/ai/warmup',
  });

  // ── Phase 133: Continual Learning ─────────────────────────────────

  registerApiProxyTool(server, client, middleware, {
    name: 'training_dataset_refresh',
    description:
      'Create a dataset refresh job that pulls new conversations into a training dataset',
    method: 'post',
    inputSchema: {
      name: z.string().describe('Refresh job name'),
      targetDatasetId: z.string().optional().describe('Target curated dataset ID'),
      scheduleCron: z.string().optional().describe('Cron schedule for auto-refresh'),
    },
    buildPath: () => '/api/v1/training/dataset-refresh/jobs',
    buildBody: (args) => ({ ...args, curationRules: {} }),
  });

  registerApiProxyTool(server, client, middleware, {
    name: 'training_drift_check',
    description: 'Run an immediate drift check across all personality quality baselines',
    method: 'post',
    inputSchema: {},
    buildPath: () => '/api/v1/training/drift/check',
  });

  registerApiProxyTool(server, client, middleware, {
    name: 'training_drift_baseline',
    description: 'Compute a quality score baseline for a personality for drift detection',
    method: 'post',
    inputSchema: {
      personalityId: z.string().describe('Personality ID'),
      threshold: z.number().optional().describe('Drift alert threshold (default 0.15)'),
    },
    buildPath: () => '/api/v1/training/drift/baselines',
  });

  registerApiProxyTool(server, client, middleware, {
    name: 'training_online_update',
    description: 'Start an online LoRA adapter update from the given conversations',
    method: 'post',
    inputSchema: {
      personalityId: z.string().describe('Personality ID'),
      adapterName: z.string().describe('Output adapter name'),
      conversationIds: z
        .array(z.string())
        .min(1)
        .describe('IDs of the conversations to learn from'),
      gradientAccumulationSteps: z
        .number()
        .int()
        .optional()
        .describe('Gradient accumulation steps (default 4)'),
      replayBufferSize: z.number().int().optional().describe('Replay buffer size (default 100)'),
    },
    buildPath: () => '/api/v1/training/online-updates',
  });
}
