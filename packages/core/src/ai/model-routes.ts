/**
 * Model Routes — View current model config and switch models at runtime.
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { SecureYeoman } from '../secureyeoman.js';
import { getAvailableModelsAsync } from './cost-calculator.js';
import { ModelRouter, profileTask } from './model-router.js';
import { sendError, toErrorMessage } from '../utils/errors.js';
import { getSecret } from '../config/loader.js';
import { OllamaProvider } from './providers/ollama.js';
import os from 'os';

const LOCAL_PROVIDERS = new Set(['ollama', 'lmstudio', 'localai']);

/** The dashboard gives up after a minute without a word. */
const PULL_KEEP_ALIVE_MS = 10_000;

async function pingLocalProvider(
  provider: string,
  baseUrl: string
): Promise<{ reachable: boolean; latencyMs: number }> {
  const healthUrl = provider === 'ollama' ? `${baseUrl}/api/tags` : `${baseUrl}/v1/models`;
  const start = Date.now();
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(5000) });
    const latencyMs = Date.now() - start;
    return { reachable: res.ok, latencyMs };
  } catch {
    return { reachable: false, latencyMs: Date.now() - start };
  }
}

export interface ModelRoutesOptions {
  secureYeoman: SecureYeoman;
}

interface SwitchModelBody {
  provider: string;
  model: string;
}

interface ModelConfigPatchBody {
  localFirst: boolean;
}

export function registerModelRoutes(app: FastifyInstance, opts: ModelRoutesOptions): void {
  const { secureYeoman } = opts;

  app.get('/api/v1/model/info', async (_request, reply: FastifyReply) => {
    try {
      const config = secureYeoman.getConfig();
      const modelConfig = config.model;

      return {
        current: {
          provider: modelConfig.provider,
          model: modelConfig.model,
          maxTokens: modelConfig.maxTokens,
          temperature: modelConfig.temperature,
          localFirst: modelConfig.localFirst ?? false,
        },
        available: await getAvailableModelsAsync(true),
      };
    } catch (err) {
      const message = toErrorMessage(err);
      return sendError(reply, 500, message);
    }
  });

  app.patch(
    '/api/v1/model/config',
    async (request: FastifyRequest<{ Body: ModelConfigPatchBody }>, reply: FastifyReply) => {
      const { localFirst } = request.body;
      if (typeof localFirst !== 'boolean') {
        return sendError(reply, 400, 'localFirst (boolean) is required');
      }
      try {
        await secureYeoman.setLocalFirst(localFirst);
        return { success: true, localFirst };
      } catch (err) {
        const message = toErrorMessage(err);
        return sendError(reply, 500, message);
      }
    }
  );

  app.post(
    '/api/v1/model/switch',
    async (request: FastifyRequest<{ Body: SwitchModelBody }>, reply: FastifyReply) => {
      const { provider, model } = request.body;

      if (!provider || !model) {
        return sendError(reply, 400, 'provider and model are required');
      }

      const validProviders = [
        'anthropic',
        'openai',
        'gemini',
        'ollama',
        'opencode',
        'lmstudio',
        'localai',
        'deepseek',
        'mistral',
        'grok',
        'letta',
        'groq',
        'openrouter',
      ];
      if (!validProviders.includes(provider)) {
        return sendError(
          reply,
          400,
          `Invalid provider. Must be one of: ${validProviders.join(', ')}`
        );
      }

      try {
        secureYeoman.switchModel(provider, model);
        return { success: true, model: `${provider}/${model}` };
      } catch (err) {
        const message = toErrorMessage(err);
        return sendError(reply, 500, `Failed to switch model: ${message}`);
      }
    }
  );

  // ── Persistent model default ────────────────────────────────────────

  app.get('/api/v1/model/default', async (_request, reply: FastifyReply) => {
    try {
      const def = secureYeoman.getModelDefault();
      return { provider: def?.provider ?? null, model: def?.model ?? null };
    } catch (err) {
      const message = toErrorMessage(err);
      return sendError(reply, 500, message);
    }
  });

  app.post(
    '/api/v1/model/default',
    async (request: FastifyRequest<{ Body: SwitchModelBody }>, reply: FastifyReply) => {
      const { provider, model } = request.body;

      if (!provider || !model) {
        return sendError(reply, 400, 'provider and model are required');
      }

      try {
        await secureYeoman.setModelDefault(provider, model);
        return { success: true, provider, model };
      } catch (err) {
        const message = toErrorMessage(err);
        if (message.startsWith('Invalid provider')) {
          return sendError(reply, 400, message);
        }
        return sendError(reply, 500, `Failed to set model default: ${message}`);
      }
    }
  );

  app.delete('/api/v1/model/default', async (_request, reply: FastifyReply) => {
    try {
      await secureYeoman.clearModelDefault();
      return reply.code(204).send();
    } catch (err) {
      const message = toErrorMessage(err);
      return sendError(reply, 500, message);
    }
  });

  // Cost optimization recommendations
  app.get('/api/v1/model/cost-recommendations', async (_request, reply: FastifyReply) => {
    try {
      const costOptimizer = secureYeoman.getCostOptimizer();
      if (!costOptimizer) {
        return sendError(reply, 503, 'Cost optimizer not available (AI client not initialized)');
      }
      return costOptimizer.analyze();
    } catch (err) {
      const message = toErrorMessage(err);
      return sendError(reply, 500, message);
    }
  });

  // ── Detailed cost analysis ──────────────────────────────────────────────────

  app.get(
    '/api/v1/model/cost-analysis',
    async (
      request: FastifyRequest<{ Querystring: { days?: string; personalityId?: string } }>,
      reply: FastifyReply
    ) => {
      try {
        const costOptimizer = secureYeoman.getCostOptimizer();
        if (!costOptimizer) {
          return sendError(reply, 503, 'Cost optimizer not available (AI client not initialized)');
        }
        const days = request.query.days ? parseInt(request.query.days, 10) : undefined;
        const personalityId = request.query.personalityId || undefined;
        return await costOptimizer.analyzeDetailed({ days, personalityId });
      } catch (err) {
        const message = toErrorMessage(err);
        return sendError(reply, 500, message);
      }
    }
  );

  // ── Routing suggestions ────────────────────────────────────────────────────

  app.get('/api/v1/model/routing-suggestions', async (_request, reply: FastifyReply) => {
    try {
      const costOptimizer = secureYeoman.getCostOptimizer();
      if (!costOptimizer) {
        return sendError(reply, 503, 'Cost optimizer not available (AI client not initialized)');
      }
      return await costOptimizer.getRoutingSuggestions();
    } catch (err) {
      const message = toErrorMessage(err);
      return sendError(reply, 500, message);
    }
  });

  // ── Cost forecast ──────────────────────────────────────────────────────────

  app.get(
    '/api/v1/model/cost-forecast',
    async (request: FastifyRequest<{ Querystring: { days?: string } }>, reply: FastifyReply) => {
      try {
        const costOptimizer = secureYeoman.getCostOptimizer();
        if (!costOptimizer) {
          return sendError(reply, 503, 'Cost optimizer not available (AI client not initialized)');
        }
        const days = request.query.days ? parseInt(request.query.days, 10) : 30;
        return await costOptimizer.forecast(days);
      } catch (err) {
        const message = toErrorMessage(err);
        return sendError(reply, 500, message);
      }
    }
  );

  // ── Cost estimation (pre-execution) ─────────────────────────────────────────

  app.post(
    '/api/v1/model/estimate-cost',
    async (
      request: FastifyRequest<{
        Body: {
          task: string;
          context?: string;
          tokenBudget?: number;
          roleCount?: number;
          allowedModels?: string[];
        };
      }>,
      reply: FastifyReply
    ) => {
      const {
        task,
        context,
        tokenBudget = 50000,
        roleCount = 1,
        allowedModels = [],
      } = request.body;

      if (!task || typeof task !== 'string') {
        return sendError(reply, 400, 'task is required and must be a string');
      }

      try {
        const costOptimizer = secureYeoman.getCostOptimizer();
        if (!costOptimizer) {
          return sendError(reply, 503, 'Cost calculator not available');
        }

        const costCalculator = secureYeoman.getCostCalculator();
        if (!costCalculator) {
          return sendError(reply, 503, 'Cost calculator not available');
        }

        const router = new ModelRouter(costCalculator);
        let activeProvider: string | undefined;
        try {
          activeProvider = secureYeoman.getAIClient()?.getProviderName();
        } catch {
          // AI client may not be initialized yet — route without activeProvider
        }
        const decision = router.route(task, {
          allowedModels,
          tokenBudget,
          context,
          activeProvider,
        });

        const taskProfile = profileTask(task, context);
        const perRoleCost = decision.estimatedCostUsd;
        const totalEstimatedCost = perRoleCost * roleCount;

        return {
          task: { type: taskProfile.taskType, complexity: taskProfile.complexity },
          selectedModel: decision.selectedModel,
          selectedProvider: decision.selectedProvider,
          tier: decision.tier,
          confidence: decision.confidence,
          estimatedCostUsd: totalEstimatedCost,
          estimatedCostPerRoleUsd: perRoleCost,
          roleCount,
          cheaperAlternative: decision.cheaperAlternative
            ? {
                ...decision.cheaperAlternative,
                estimatedTotalCostUsd: decision.cheaperAlternative.estimatedCostUsd * roleCount,
              }
            : null,
        };
      } catch (err) {
        const message = toErrorMessage(err);
        return sendError(reply, 500, message);
      }
    }
  );

  // ── Ollama Model Lifecycle ─────────────────────────────────────────────────

  // A download takes hours, and the gateway waits for open answers when it stops
  const stopping = new AbortController();
  app.addHook('preClose', async () => {
    stopping.abort(new Error('The server is stopping'));
  });

  app.post(
    '/api/v1/model/ollama/pull',
    async (request: FastifyRequest<{ Body: { model: string } }>, reply: FastifyReply) => {
      const { model } = request.body;
      if (!model || typeof model !== 'string') {
        return sendError(reply, 400, 'model is required');
      }

      const config = secureYeoman.getConfig();
      const { provider, baseUrl } = config.model;
      if (provider !== 'ollama') {
        return sendError(
          reply,
          400,
          'Pull is only available when Ollama is the configured provider'
        );
      }

      const ollamaBaseUrl = baseUrl ?? 'http://localhost:11434';

      // Whoever goes away wants the download no more: that is how the command line
      // and the dashboard cancel it.
      const left = new AbortController();
      reply.raw.on('close', () => {
        left.abort();
      });

      // SSE stream
      void reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      // Ollama says nothing while it checks a large file. The clients and any proxy
      // between take a silent connection for a dead one.
      const keepAlive = setInterval(() => {
        reply.raw.write(': keep-alive\n\n');
      }, PULL_KEEP_ALIVE_MS);

      try {
        for await (const progress of OllamaProvider.pull(ollamaBaseUrl, model, {
          signal: AbortSignal.any([left.signal, stopping.signal]),
        })) {
          reply.raw.write(`data: ${JSON.stringify(progress)}\n\n`);
        }
        reply.raw.write(`data: ${JSON.stringify({ status: 'done' })}\n\n`);
      } catch (err) {
        if (!left.signal.aborted) {
          reply.raw.write(`data: ${JSON.stringify({ error: toErrorMessage(err) })}\n\n`);
        }
      } finally {
        clearInterval(keepAlive);
        reply.raw.end();
      }
      return reply;
    }
  );

  app.delete(
    '/api/v1/model/ollama/:name',
    async (request: FastifyRequest<{ Params: { name: string } }>, reply: FastifyReply) => {
      const { name } = request.params;

      const config = secureYeoman.getConfig();
      const { provider, baseUrl } = config.model;
      if (provider !== 'ollama') {
        return sendError(
          reply,
          400,
          'Delete is only available when Ollama is the configured provider'
        );
      }

      const ollamaBaseUrl = baseUrl ?? 'http://localhost:11434';

      try {
        await OllamaProvider.deleteModel(ollamaBaseUrl, name);
        return reply.code(204).send();
      } catch (err) {
        const message = toErrorMessage(err);
        if (message === 'Model not found') {
          return sendError(reply, 404, message);
        }
        return sendError(reply, 500, message);
      }
    }
  );

  // ── AI Provider Health ───────────────────────────────────────────────────
  // Pings the active provider to check reachability.
  // Local providers (ollama, lmstudio, localai) are pinged via HTTP.
  // Cloud providers return 'configured' / 'missing_key' status without a live ping.

  // ── Provider Health Dashboard (Phase 119) ──────────────────────────
  // Returns per-provider health metrics from the ring-buffer tracker.

  app.get('/api/v1/model/health', async (_request, reply: FastifyReply) => {
    try {
      const healthTracker = secureYeoman.getProviderHealthTracker?.();
      if (!healthTracker) {
        return sendError(reply, 503, 'Provider health tracker not available');
      }
      return healthTracker.getAllHealth();
    } catch (err) {
      const message = toErrorMessage(err);
      return sendError(reply, 500, message);
    }
  });

  app.get('/api/v1/ai/health', async (_request, reply: FastifyReply) => {
    try {
      const config = secureYeoman.getConfig();
      const { provider, model, baseUrl, apiKeyEnv } = config.model;
      const isLocal = LOCAL_PROVIDERS.has(provider);

      // Hoosh gateway — ping health endpoint directly
      if (provider === 'hoosh' || provider === 'agnos') {
        const gatewayUrl = baseUrl ?? 'http://127.0.0.1:8088';
        const start = Date.now();
        try {
          const res = await fetch(`${gatewayUrl}/v1/health`, {
            signal: AbortSignal.timeout(5000),
          });
          const latencyMs = Date.now() - start;
          return {
            status: res.ok ? 'reachable' : 'unreachable',
            provider,
            model,
            local: true,
            baseUrl: gatewayUrl,
            latencyMs: res.ok ? latencyMs : undefined,
            gateway: true,
          };
        } catch {
          return {
            status: 'unreachable',
            provider,
            model,
            local: true,
            baseUrl: gatewayUrl,
            gateway: true,
          };
        }
      }

      if (isLocal) {
        const providerBaseUrl =
          baseUrl ??
          (provider === 'ollama'
            ? 'http://localhost:11434'
            : provider === 'lmstudio'
              ? 'http://localhost:1234'
              : 'http://localhost:8080');
        const { reachable, latencyMs } = await pingLocalProvider(provider, providerBaseUrl);

        // Quantization memory warning for Ollama
        let modelSize: number | undefined;
        let memoryWarning: string | undefined;
        if (provider === 'ollama' && reachable) {
          try {
            const models = await OllamaProvider.fetchAvailableModels(providerBaseUrl);
            const info = models.find((m) => m.id === model || m.id.startsWith(model + ':'));
            if (info?.size) {
              modelSize = info.size;
              const totalMem = os.totalmem();
              if (info.size > totalMem * 0.8) {
                const sizeGb = (info.size / 1e9).toFixed(1);
                const memGb = (totalMem / 1e9).toFixed(1);
                memoryWarning =
                  `Model "${model}" (${sizeGb} GB) may exceed available RAM (${memGb} GB). ` +
                  `Consider a lower quantization (e.g. Q4_K_M).`;
              }
            }
          } catch {
            // non-fatal
          }
        }

        return {
          status: reachable ? 'reachable' : 'unreachable',
          provider,
          model,
          local: true,
          baseUrl: providerBaseUrl,
          latencyMs: reachable ? latencyMs : undefined,
          ...(modelSize !== undefined ? { modelSize } : {}),
          ...(memoryWarning ? { memoryWarning } : {}),
        };
      }

      // Cloud providers — check API key presence
      const key = getSecret(apiKeyEnv);
      return {
        status: key ? 'configured' : 'missing_key',
        provider,
        model,
        local: false,
      };
    } catch (err) {
      const message = toErrorMessage(err);
      return sendError(reply, 500, message);
    }
  });
}
