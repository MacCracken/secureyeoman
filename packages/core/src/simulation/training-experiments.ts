/**
 * The experiments of a simulation, connected to the gateway: its fine-tuning jobs run them, its
 * evaluation measures them, and its model proposes the next one.
 */

import type { AIClient } from '../ai/client.js';
import type { SecureLogger } from '../logging/logger.js';
import type { SecureYeoman } from '../secureyeoman.js';
import type { FinetuneManager } from '../training/finetune-manager.js';
import { errorToString } from '../utils/errors.js';
import { sleep } from '../utils/sleep.js';
import {
  ExperimentRunner,
  type ExperimentHypothesis,
  type ExperimentRunnerOpts,
} from './experiment-runner.js';
import { InMemoryExperimentStore } from './experiment-store.js';
import { TrainingExecutor, type TrainingJobLauncher } from './training-executor.js';

const POLL_MS = 5000;
const ANSWER_TIMEOUT_MS = 120_000;

function createLauncher(finetune: FinetuneManager, ollamaUrl: string): TrainingJobLauncher {
  return {
    createJob: async (config) => {
      if (!config.datasetPath) {
        throw new Error('The parameters name no datasetPath, the file to train with');
      }
      const job = await finetune.createJob(config);
      await finetune.startJob(job.id);
      return job;
    },

    waitForCompletion: async (jobId, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const job = await finetune.getJob(jobId);
        if (!job) return { status: 'failed', errorMessage: 'Job not found' };
        if (job.status === 'complete') return { status: 'complete', adapterPath: job.adapterPath };
        if (job.status === 'failed') return { status: 'failed', errorMessage: job.errorMessage };
        if (job.status === 'cancelled') return { status: 'failed', errorMessage: 'Job cancelled' };
        await sleep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
      }
      // Every run has the same budget: the training may not go on after it
      await finetune.cancelJob(jobId);
      return {
        status: 'failed',
        errorMessage: `The training did not end within ${timeoutMs / 1000} s (budget.maxDurationMs)`,
      };
    },

    loadModel: async (jobId) => {
      try {
        await finetune.registerWithOllama(jobId, ollamaUrl);
      } catch (err) {
        throw new Error(`Ollama cannot load the trained model: ${errorToString(err)}`, {
          cause: err,
        });
      }
      const model = (await finetune.getJob(jobId))?.adapterName;
      return async (prompt) => {
        const response = await fetch(`${ollamaUrl}/api/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, prompt, stream: false }),
          signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`Ollama answered ${response.status}`);
        return ((await response.json()) as { response?: string }).response ?? '';
      };
    },
  };
}

/** Has the model propose the next run, for the sessions that say what may be varied. */
function createProposer(
  getAIClient: () => Pick<AIClient, 'chat'>
): NonNullable<ExperimentRunnerOpts['proposeExperiment']> {
  return async (session, history) => {
    const { mutableKeys, bounds, frozenKeys } = session.constraints;
    // A run costs computing time: without a word on what may change, only submitted ones are made
    if (mutableKeys.length === 0) return null;

    const response = await getAIClient().chat({
      messages: [
        {
          role: 'system',
          content:
            'You search for the best parameters of a model training. Propose the next run: change ' +
            'little at a time, learn from the runs so far and do not repeat one. Answer with JSON ' +
            'only: {"description": "what the run tests", "modifications": {"parameter": value}, ' +
            '"expectedOutcome": "what you expect"}. Use only the parameters in mutableKeys, ' +
            'within bounds.',
        },
        {
          role: 'user',
          content: JSON.stringify({
            objective: session.objective,
            metric: session.metricName,
            better: session.lowerIsBetter ? 'lower' : 'higher',
            best: session.bestMetric,
            parameters: session.baselineParams,
            mutableKeys,
            bounds,
            frozenKeys,
            runs: history.map((run) => ({
              description: run.hypothesis.description,
              modifications: run.hypothesis.modifications,
              result: run.result?.primaryMetric ?? run.errorMessage,
              retained: run.retained,
            })),
          }),
        },
      ],
      stream: false,
    });

    const json = /\{[\s\S]*\}/.exec(response.content)?.[0];
    let proposed: { [K in keyof ExperimentHypothesis]?: unknown } = {};
    try {
      if (json) proposed = JSON.parse(json) as typeof proposed;
    } catch {
      // Treated as an answer without a proposal
    }
    const { description, modifications, expectedOutcome } = proposed;
    if (!modifications || typeof modifications !== 'object') {
      throw new Error('The answer of the model holds no proposal');
    }
    return {
      description: typeof description === 'string' ? description : 'Proposed by the model',
      modifications: modifications as Record<string, unknown>,
      expectedOutcome: typeof expectedOutcome === 'string' ? expectedOutcome : '',
    };
  };
}

export function createExperimentRunner(
  gateway: Pick<
    SecureYeoman,
    | 'getAIClient'
    | 'getConfig'
    | 'getEvaluationManager'
    | 'getExperimentRegistryManager'
    | 'getFinetuneManager'
  >,
  logger: SecureLogger
): ExperimentRunner {
  const finetune = gateway.getFinetuneManager();
  const evaluation = gateway.getEvaluationManager();
  const registry = gateway.getExperimentRegistryManager();
  const { model } = gateway.getConfig();
  const ollamaUrl =
    (model.provider === 'ollama' && model.baseUrl?.replace(/\/+$/, '')) || 'http://localhost:11434';

  const executor = new TrainingExecutor({
    logger,
    jobLauncher: finetune ? createLauncher(finetune, ollamaUrl) : undefined,
    evaluator: evaluation
      ? {
          evaluate: async (config) => {
            const datasetPath = finetune?.findData(config.datasetPath ?? '');
            if (!datasetPath) {
              throw new Error(
                `The evaluation needs a dataset in the training directory: ${config.datasetPath}`
              );
            }
            const { evalId, metrics } = await evaluation.runEvaluation({ ...config, datasetPath });
            return { evalId, metrics: metrics as unknown as Record<string, number> };
          },
        }
      : undefined,
    tracker: registry ?? undefined,
  });

  return new ExperimentRunner({
    store: new InMemoryExperimentStore(),
    logger,
    proposeExperiment: createProposer(() => gateway.getAIClient()),
    executeExperiment: executor.createExecutor(),
  });
}
