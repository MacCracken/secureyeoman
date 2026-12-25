/**
 * Experiments with the real training managers. `docker` and `ollama` are stand-ins on the PATH:
 * the one "trains" by writing the configuration as the adapter, the other keeps the Modelfile.
 * The model answers right when it was trained with a LoRA rank of 32.
 */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNoopLogger } from '../logging/logger.js';
import type { SecureYeoman } from '../secureyeoman.js';
import { getPool } from '../storage/pg-pool.js';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../test-setup.js';
import { EvaluationManager } from '../training/evaluation-manager.js';
import { ExperimentRegistryManager } from '../training/experiment-registry.js';
import { FinetuneManager } from '../training/finetune-manager.js';
import type { ExperimentRun, ExperimentSession } from './experiment-runner.js';
import { MoodEngine } from './mood-engine.js';
import { registerSimulationRoutes } from './simulation-routes.js';
import { SimulationStore } from './simulation-store.js';
import { SpatialEngine } from './spatial-engine.js';
import { TickDriver } from './tick-driver.js';
import { createExperimentRunner } from './training-experiments.js';

vi.mock('../utils/sleep.js', () => ({
  sleep: () => new Promise((resolve) => setTimeout(resolve, 10)),
}));

const DOCKER = `#!${process.execPath}
const { readFileSync, rmSync, writeFileSync } = require('node:fs');
const [command, ...args] = process.argv.slice(2);
const running = (name) => __dirname + '/' + name + '.pid';
if (command === 'stop') {
  process.kill(Number(readFileSync(running(args[0]), 'utf8')), 'SIGKILL');
  rmSync(running(args[0]));
  process.exit(0);
}
const line = args[args.indexOf('--mount') + 1];
const workspace = /"source=(.*?)"/.exec(line)[1];
const config = readFileSync(workspace + '/config.json', 'utf8');
writeFileSync(running(args[args.indexOf('--name') + 1]), String(process.pid));
if (JSON.parse(config).base_model === 'slow') setTimeout(() => {}, 60_000);
else writeFileSync(workspace + '/adapter/adapter.json', config);
`;

const OLLAMA = `#!${process.execPath}
const { readFileSync, writeFileSync } = require('node:fs');
const [, name, , modelfile] = process.argv.slice(2);
writeFileSync(__dirname + '/' + name + '.model', readFileSync(modelfile));
`;

const chat = vi.fn();
let dir: string;
let ollama: Server;
let app: FastifyInstance;
let finetune: FinetuneManager;
let registry: ExperimentRegistryManager;

beforeAll(async () => {
  await setupTestDb();
  dir = mkdtempSync(join(tmpdir(), 'sy-experiments-'));
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'data'));
  for (const [name, script] of Object.entries({ docker: DOCKER, ollama: OLLAMA })) {
    writeFileSync(join(dir, 'bin', name), script);
    chmodSync(join(dir, 'bin', name), 0o755);
  }
  const turn = (from: string, value: string) => ({ from, value });
  writeFileSync(
    join(dir, 'data', 'train.jsonl'),
    JSON.stringify({ conversations: [turn('human', 'Capital?'), turn('gpt', 'Paris')] })
  );

  ollama = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      const { model } = JSON.parse(body) as { model: string };
      const modelfile = readFileSync(join(dir, 'bin', `${model}.model`), 'utf8');
      const adapter = /^ADAPTER (.*)$/m.exec(modelfile)![1]!;
      const { lora_rank } = JSON.parse(readFileSync(join(adapter, 'adapter.json'), 'utf8')) as {
        lora_rank: number;
      };
      res.end(JSON.stringify({ response: lora_rank === 32 ? 'Paris' : 'Rome' }));
    });
  });
  await new Promise<void>((resolve) => ollama.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  ollama.close();
  rmSync(dir, { recursive: true, force: true });
  await teardownTestDb();
});

beforeEach(async () => {
  await truncateAllTables();
  vi.stubEnv('PATH', join(dir, 'bin') + delimiter + process.env.PATH);
  chat.mockReset();

  const logger = createNoopLogger();
  const baseUrl = `http://127.0.0.1:${(ollama.address() as AddressInfo).port}/`;
  finetune = new FinetuneManager(
    getPool(),
    logger,
    join(dir, 'jobs'),
    undefined,
    undefined,
    undefined,
    [join(dir, 'data')]
  );
  registry = new ExperimentRegistryManager({ pool: getPool(), logger });
  const evaluation = new EvaluationManager(logger);
  const experimentRunner = createExperimentRunner(
    {
      getAIClient: () => ({ chat }),
      getConfig: () => ({ model: { provider: 'ollama', baseUrl } }),
      getEvaluationManager: () => evaluation,
      getExperimentRegistryManager: () => registry,
      getFinetuneManager: () => finetune,
    } as unknown as SecureYeoman,
    logger
  );
  const store = new SimulationStore();
  const moodEngine = new MoodEngine({ store, logger });
  const tickDriver = new TickDriver({ store, logger, moodEngine });
  tickDriver.onTick(experimentRunner.createTickHandler());
  app = Fastify();
  registerSimulationRoutes(app, {
    store,
    tickDriver,
    moodEngine,
    spatialEngine: new SpatialEngine({ store, logger, moodEngine }),
    experimentRunner,
  });
});

afterEach(async () => {
  await app.close();
  vi.unstubAllEnvs();
});

async function post<T>(path: string, body: object = {}, status = 200): Promise<T> {
  const res = await app.inject({ method: 'POST', url: `/api/v1/simulation${path}`, payload: body });
  expect(res.statusCode, res.body).toBe(status);
  return res.json();
}

async function get<T>(path: string): Promise<T> {
  return (await app.inject({ url: `/api/v1/simulation${path}` })).json();
}

const newSession = (more: object = {}, params: object = {}) =>
  post<ExperimentSession>(
    '/experiments/p1/sessions',
    {
      name: 'lora-rank',
      objective: 'Find the best LoRA rank',
      metricName: 'exact_match',
      lowerIsBetter: false,
      baselineParams: { loraRank: 16, datasetPath: 'train.jsonl', ...params },
      ...more,
    },
    201
  );

const submit = (session: ExperimentSession, modifications: object = {}) =>
  post<ExperimentRun>(`/experiments/sessions/${session.id}/submit`, {
    description: 'A rank',
    modifications,
  });

describe('a submitted run', () => {
  it('trains, has the trained model evaluated and keeps the better parameters', async () => {
    const session = await newSession();

    const first = await submit(session);
    expect(first).toMatchObject({ status: 'retained', result: { primaryMetric: 0 } });
    const better = await submit(session, { loraRank: 32 });
    expect(better).toMatchObject({ status: 'retained', result: { primaryMetric: 1 } });
    const worse = await submit(session, { loraRank: 8 });
    expect(worse).toMatchObject({ status: 'discarded', result: { primaryMetric: 0 } });

    expect(await get(`/experiments/sessions/${session.id}`)).toMatchObject({
      totalRuns: 3,
      bestMetric: 1,
      baselineParams: { loraRank: 32 },
    });
    expect((await finetune.listJobs()).map((job) => job.status)).toEqual(Array(3).fill('complete'));
    const tracked = await registry.listExperiments();
    expect(tracked.map((e) => [e.status, e.evalMetrics.exact_match])).toEqual([
      ['completed', 0],
      ['completed', 1],
      ['completed', 0],
    ]);
  });

  it('stops the training when its time is over', async () => {
    const session = await newSession({ budget: { maxDurationMs: 1500 } }, { baseModel: 'slow' });

    const run = await submit(session);

    expect(run).toMatchObject({
      status: 'failed',
      errorMessage: 'The training did not end within 1.5 s (budget.maxDurationMs)',
    });
    expect((await finetune.listJobs()).map((job) => job.status)).toEqual(['cancelled']);
  });

  it.each([
    ['no file to train with', { datasetPath: '' }, {}, /no datasetPath/],
    ['a metric that is not measured', {}, { metricName: 'val_loss' }, /no metric "val_loss", only/],
    ['other files to evaluate with', { evalDatasetPath: '/etc/passwd' }, {}, /training directory/],
  ])('says so for %s', async (_what, params, more, message) => {
    const run = await submit(await newSession(more, params));
    expect(run.status).toBe('failed');
    expect(run.errorMessage).toMatch(message);
  });

  it('is refused while another one of the session goes on', async () => {
    const session = await newSession({ budget: { maxDurationMs: 2000 } }, { baseModel: 'slow' });
    const going = submit(session);
    await vi.waitFor(async () => {
      expect(await finetune.listJobs()).toHaveLength(1);
    });

    const second = await post<{ message: string }>(
      `/experiments/sessions/${session.id}/submit`,
      { description: 'Too early', modifications: {} },
      409
    );
    expect(second.message).toBe('A run of this session is still going on');
    await post(`/experiments/sessions/${session.id}/pause`);
    expect((await going).status).toBe('failed');
    // The end of the run does not take the pause back
    expect(await get(`/experiments/sessions/${session.id}`)).toMatchObject({ status: 'paused' });
  });
});

describe('the ticks of a simulation', () => {
  const constraints = { mutableKeys: ['loraRank'], bounds: { loraRank: { max: 32 } } };
  const proposal = (modifications: object) => ({
    content: 'Next:\n```json\n' + JSON.stringify({ description: 'Up', modifications }) + '\n```',
  });
  const tick = () => post('/tick/p1/advance');
  const state = (session: ExperimentSession) =>
    get<ExperimentSession>(`/experiments/sessions/${session.id}`);

  beforeEach(async () => {
    await post('/tick/p1', { mode: 'turn_based' }, 201);
  });

  it('make the runs that the model proposes, within what the session allows', async () => {
    chat.mockResolvedValue(proposal({ loraRank: 64, datasetPath: '/etc/passwd' }));
    const session = await newSession({ constraints });

    await tick();
    await vi.waitFor(async () => {
      expect((await state(session)).totalRuns).toBe(1);
    }, 10_000);

    const { items } = await get<{ items: ExperimentRun[] }>(
      `/experiments/sessions/${session.id}/runs`
    );
    expect(items).toMatchObject([
      {
        status: 'retained',
        hypothesis: { description: 'Up' },
        modifiedParams: { loraRank: 32, datasetPath: 'train.jsonl' },
        result: { primaryMetric: 1 },
      },
    ]);
    expect(await state(session)).toMatchObject({ status: 'active' });

    // The next proposal is made with the result
    await tick();
    await vi.waitFor(() => {
      expect(chat).toHaveBeenCalledTimes(2);
    });
    const request = chat.mock.calls[1]![0] as { messages: { content: string }[] };
    expect(JSON.parse(request.messages[1]!.content)).toMatchObject({
      best: 1,
      runs: [{ result: 1, retained: true }],
    });
    await vi.waitFor(async () => {
      expect((await state(session)).totalRuns).toBe(2);
    }, 10_000);
  });

  it('ask for nothing when the session does not say what may be varied', async () => {
    const session = await newSession();
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(chat).not.toHaveBeenCalled();
    expect(await state(session)).toMatchObject({ status: 'active', totalRuns: 0 });
  });

  it.each([
    ['the run fails', proposal({ loraRank: 8 }), { metricName: 'val_loss' }, 1],
    ['the model proposes nothing', { content: 'I am done.' }, {}, 0],
  ])('pause the session when %s', async (_what, answer, more, runs) => {
    chat.mockResolvedValue(answer);
    const session = await newSession({ constraints, ...more });

    await tick();
    await vi.waitFor(async () => {
      expect(await state(session)).toMatchObject({ status: 'paused', totalRuns: runs });
    }, 10_000);
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(chat).toHaveBeenCalledTimes(1);
  });
});
