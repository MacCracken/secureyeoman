/**
 * Training Tools — unit tests
 */

import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerBatchInferenceRoutes } from '../../../core/src/ai/batch-inference-routes.js';
import { registerContinualLearningRoutes } from '../../../core/src/training/continual-learning-routes.js';
import { registerTrainingRoutes } from '../../../core/src/training/training-routes.js';
import { registerTrainingTools } from './training-tools.js';
import { CoreApiClient } from '../core-client.js';
import { connect, passThrough, type TestClient } from '../test-support/fake-core.js';
import type { ToolMiddleware } from './index.js';

function mockClient(overrides: Partial<CoreApiClient> = {}): CoreApiClient {
  return {
    get: vi.fn().mockResolvedValue({ items: [] }),
    post: vi.fn().mockResolvedValue({ id: 'job-1' }),
    put: vi.fn().mockResolvedValue({}),
    delete: vi.fn().mockResolvedValue({}),
    ...overrides,
  } as unknown as CoreApiClient;
}

function noopMiddleware(): ToolMiddleware {
  return {
    rateLimiter: { check: () => ({ allowed: true }), reset: vi.fn(), wrap: vi.fn() },
    inputValidator: {
      validate: () => ({ valid: true, blocked: false, warnings: [], injectionScore: 0 }),
    },
    auditLogger: { log: vi.fn(), wrap: (_t: string, _a: unknown, fn: () => unknown) => fn() },
    secretRedactor: { redact: (v: unknown) => v },
  } as unknown as ToolMiddleware;
}

describe('training-tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('registers all 14 training tools without throwing', () => {
    const server = new McpServer({ name: 'test', version: '1.0.0' });
    expect(() => registerTrainingTools(server, mockClient(), noopMiddleware())).not.toThrow();
  });

  it('registers expected tool names in globalToolRegistry', async () => {
    const server = new McpServer({ name: 'test', version: '1.0.0' });
    registerTrainingTools(server, mockClient(), noopMiddleware());

    const { globalToolRegistry } = await import('./tool-utils.js');
    const expectedTools = [
      'training_start_dpo',
      'training_start_rlhf',
      'training_hyperparam_search',
      'training_list_checkpoints',
      'training_resume_from_checkpoint',
      'ai_batch_inference',
      'ai_batch_status',
      'ai_cache_stats',
      'ai_warmup_model',
      'training_dataset_refresh',
      'training_drift_check',
      'training_drift_baseline',
      'training_online_update',
    ];

    for (const name of expectedTools) {
      expect(globalToolRegistry.has(name), `${name} should be registered`).toBe(true);
    }
  });

  describe('training_start_dpo', () => {
    it('calls POST /api/v1/training/finetune/jobs with dpo method', async () => {
      const client = mockClient();
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerTrainingTools(server, client, noopMiddleware());

      const { globalToolRegistry } = await import('./tool-utils.js');
      const handler = globalToolRegistry.get('training_start_dpo')!;
      await handler({
        name: 'dpo-job',
        baseModel: 'llama3',
        adapterName: 'adapter-1',
        datasetPath: '/data/prefs.jsonl',
      });

      expect(client.post).toHaveBeenCalledWith(
        '/api/v1/training/finetune/jobs',
        expect.objectContaining({ trainingMethod: 'dpo', name: 'dpo-job' })
      );
    });
  });

  describe('training_start_rlhf', () => {
    it('calls POST /api/v1/training/finetune/jobs with rlhf method', async () => {
      const client = mockClient();
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerTrainingTools(server, client, noopMiddleware());

      const { globalToolRegistry } = await import('./tool-utils.js');
      const handler = globalToolRegistry.get('training_start_rlhf')!;
      await handler({
        name: 'rlhf-job',
        baseModel: 'llama3',
        adapterName: 'adapter-2',
        datasetPath: '/data/train.jsonl',
        rewardModelPath: '/models/reward',
      });

      expect(client.post).toHaveBeenCalledWith(
        '/api/v1/training/finetune/jobs',
        expect.objectContaining({ trainingMethod: 'rlhf' })
      );
    });
  });

  describe('training_list_checkpoints', () => {
    it('calls GET /api/v1/training/finetune/jobs/:jobId/checkpoints', async () => {
      const client = mockClient();
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerTrainingTools(server, client, noopMiddleware());

      const { globalToolRegistry } = await import('./tool-utils.js');
      const handler = globalToolRegistry.get('training_list_checkpoints')!;
      await handler({ jobId: 'job-123' });

      expect(client.get).toHaveBeenCalledWith(
        '/api/v1/training/finetune/jobs/job-123/checkpoints',
        undefined
      );
    });
  });

  describe('training_resume_from_checkpoint', () => {
    it('calls POST with checkpoint path', async () => {
      const client = mockClient();
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerTrainingTools(server, client, noopMiddleware());

      const { globalToolRegistry } = await import('./tool-utils.js');
      const handler = globalToolRegistry.get('training_resume_from_checkpoint')!;
      await handler({ jobId: 'job-1', checkpointPath: '/ckpt/step-100' });

      expect(client.post).toHaveBeenCalledWith('/api/v1/training/finetune/jobs/job-1/resume', {
        checkpointPath: '/ckpt/step-100',
      });
    });
  });

  describe('ai_cache_stats', () => {
    it('calls GET /api/v1/ai/cache/stats', async () => {
      const client = mockClient();
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerTrainingTools(server, client, noopMiddleware());

      const { globalToolRegistry } = await import('./tool-utils.js');
      const handler = globalToolRegistry.get('ai_cache_stats')!;
      await handler({});

      expect(client.get).toHaveBeenCalledWith('/api/v1/ai/cache/stats', undefined);
    });
  });

  describe('ai_warmup_model', () => {
    it('calls POST /api/v1/ai/warmup', async () => {
      const client = mockClient();
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerTrainingTools(server, client, noopMiddleware());

      const { globalToolRegistry } = await import('./tool-utils.js');
      const handler = globalToolRegistry.get('ai_warmup_model')!;
      await handler({ model: 'llama3:8b', systemPrompt: 'You are helpful.' });

      expect(client.post).toHaveBeenCalledWith(
        '/api/v1/ai/warmup',
        expect.objectContaining({ model: 'llama3:8b' })
      );
    });
  });

  describe('training_dataset_refresh', () => {
    it('calls POST with curationRules appended', async () => {
      const client = mockClient();
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerTrainingTools(server, client, noopMiddleware());

      const { globalToolRegistry } = await import('./tool-utils.js');
      const handler = globalToolRegistry.get('training_dataset_refresh')!;
      await handler({ name: 'refresh-1' });

      expect(client.post).toHaveBeenCalledWith(
        '/api/v1/training/dataset-refresh/jobs',
        expect.objectContaining({ name: 'refresh-1', curationRules: {} })
      );
    });
  });

  describe('training_drift_check', () => {
    it('calls POST /api/v1/training/drift/check', async () => {
      const client = mockClient();
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerTrainingTools(server, client, noopMiddleware());

      const { globalToolRegistry } = await import('./tool-utils.js');
      const handler = globalToolRegistry.get('training_drift_check')!;
      await handler({});

      expect(client.post).toHaveBeenCalledWith('/api/v1/training/drift/check', {});
    });
  });

  describe('training_drift_baseline', () => {
    it('calls POST /api/v1/training/drift/baselines', async () => {
      const client = mockClient();
      const server = new McpServer({ name: 'test', version: '1.0.0' });
      registerTrainingTools(server, client, noopMiddleware());

      const { globalToolRegistry } = await import('./tool-utils.js');
      const handler = globalToolRegistry.get('training_drift_baseline')!;
      await handler({ personalityId: 'p-1', threshold: 0.2 });

      expect(client.post).toHaveBeenCalledWith(
        '/api/v1/training/drift/baselines',
        expect.objectContaining({ personalityId: 'p-1' })
      );
    });
  });
});

describe('jobs on the TypeScript gateway', () => {
  /** What the managers behind the gateway's own routes were asked for, in this order. */
  let asked: [string, unknown][];
  let tools: TestClient;

  beforeEach(async () => {
    asked = [];
    const manager = (what: string) => {
      const create = async (job: object) => {
        asked.push([`create ${what}`, job]);
        return { id: `${what}-1`, status: 'pending' };
      };
      const start = async (id: string) => {
        asked.push([`start ${what}`, id]);
      };
      return () => ({
        create,
        createJob: create,
        startSearch: start,
        startJob: start,
        executeJob: start,
      });
    };
    const secureYeoman = {
      getLicenseManager: () => ({ isFeatureAllowed: () => true }),
      getBatchInferenceManager: manager('batch'),
      getHyperparamSearchManager: manager('search'),
      getOnlineUpdateManager: manager('update'),
    } as never;
    const gateway = Fastify();
    registerBatchInferenceRoutes(gateway, { secureYeoman });
    registerTrainingRoutes(gateway, { secureYeoman });
    registerContinualLearningRoutes(gateway, { secureYeoman });

    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const answer = await gateway.inject({
        method: init.method as 'POST',
        url: new URL(url).pathname,
        headers: init.headers as Record<string, string>,
        payload: init.body as string | undefined,
      });
      return new Response(answer.body, {
        status: answer.statusCode,
        headers: { 'content-type': String(answer.headers['content-type']) },
      });
    });
    const core = new CoreApiClient({ coreUrl: 'http://core.test', apiKey: 'key' });
    tools = await connect((server) => {
      registerTrainingTools(server, core, passThrough());
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ai_batch_inference runs the prompts', async () => {
    const batch = {
      name: 'b',
      prompts: [{ id: 'one', prompt: 'Hello', systemPrompt: 'Be brief.' }],
      concurrency: 2,
    };
    const result = await tools.call('ai_batch_inference', batch);
    expect(result.text).toContain('batch-1');
    expect(asked).toEqual([
      ['create batch', batch],
      ['start batch', 'batch-1'],
    ]);
    expect((await tools.call('ai_batch_inference', { name: 'b' })).isError).toBe(true);
  });

  it('training_hyperparam_search creates the search and starts it', async () => {
    const search = {
      name: 's',
      baseConfig: { baseModel: 'llama3', datasetPath: '/data/train.jsonl', epochs: 1 },
      paramSpace: { learningRate: [0.0001, 0.0002], loraRank: [8, 16] },
      searchStrategy: 'grid',
      maxTrials: 4,
    };
    const result = await tools.call('training_hyperparam_search', search);
    expect(result.json()).toEqual({ id: 'search-1', status: 'running' });
    expect(asked).toEqual([
      ['create search', search],
      ['start search', 'search-1'],
    ]);
  });

  it.each([
    ['varies nothing', {}],
    ['varies what no trial takes', { dropout: [0.1] }],
  ])('training_hyperparam_search refuses a search that %s', async (_what, paramSpace) => {
    const result = await tools.call('training_hyperparam_search', {
      name: 's',
      baseConfig: { baseModel: 'llama3', datasetPath: '/data/train.jsonl' },
      paramSpace,
      searchStrategy: 'random',
    });
    expect(result.isError).toBe(true);
    expect(asked).toEqual([]);
  });

  it('training_online_update learns from the given conversations', async () => {
    const update = { personalityId: 'p-1', adapterName: 'a', conversationIds: ['c-1', 'c-2'] };
    const result = await tools.call('training_online_update', update);
    expect(result.text).toContain('update-1');
    expect(asked).toEqual([
      ['create update', update],
      ['start update', 'update-1'],
    ]);
  });
});
