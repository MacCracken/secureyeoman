/**
 * Fine-tuning and online updates with a `docker` that is a stand-in: a script on the PATH that
 * does what the real one does with the arguments, and "trains" without a container.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IfranManager } from '../integrations/ifran/ifran-manager.js';
import { createNoopLogger } from '../logging/logger.js';
import { getPool } from '../storage/pg-pool.js';
import { setupTestDb, teardownTestDb, truncateAllTables } from '../test-setup.js';
import { FinetuneManager, type FinetuneJobConfig } from './finetune-manager.js';
import { OnlineUpdateManager } from './online-update-manager.js';

vi.mock('../utils/sleep.js', () => ({
  sleep: () => new Promise((resolve) => setTimeout(resolve, 10)),
}));

/** What the base model of a job is called decides how its training goes. */
const DOCKER = `#!${process.execPath}
const { existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const [command, ...args] = process.argv.slice(2);
const running = (name) => __dirname + '/' + name + '.pid';
if (command === 'stop') {
  if (!existsSync(running(args[0]))) { console.error('No such container'); process.exit(1); }
  process.kill(Number(readFileSync(running(args[0]), 'utf8')), 'SIGKILL');
  rmSync(running(args[0]));
  process.exit(0);
}
const after = (flag) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));
const mounts = after('--mount').map((line) => {
  const part = (key) => new RegExp('"' + key + '=(.*?)"').exec(line)[1];
  return { source: part('source'), target: part('target'), readonly: line.endsWith('readonly') };
});
const path = (inside) => {
  const mount = mounts.find(({ target }) => inside === target || inside.startsWith(target + '/'));
  return mount ? mount.source + inside.slice(mount.target.length) : '/not-there' + inside;
};
const config = JSON.parse(readFileSync(path('/workspace/config.json'), 'utf8'));
const model = config.base_model ?? 'fine';
if (model === 'no-image') { console.error('Unable to find image'); process.exit(125); }
if (model === 'download') { console.log('Pulling'); return setTimeout(() => {}, 60_000); }
if (model === 'pulled') {
  // The container is made just when Docker is told to end, and does not care
  process.on('SIGTERM', () => writeFileSync(running(after('--name')[0]), String(process.pid)));
  console.log('Pulling');
  return setTimeout(() => {}, 60_000);
}
writeFileSync(running(after('--name')[0]), String(process.pid));
if (model === 'slow') { console.log('step 1'); return setTimeout(() => {}, 60_000); }
if (model === 'broken') { console.error('CUDA out of memory'); process.exit(1); }
const data = readFileSync(path(config.dataset_path), 'utf8');
writeFileSync(path('/workspace/adapter/adapter.json'), JSON.stringify({ config, mounts, data }));
setTimeout(() => process.exit(0), 300);
`;

let dir: string;
let dataDir: string;
let finetune: FinetuneManager;
let online: OnlineUpdateManager;
const ifran = {
  isAvailable: () => true,
  delegateTrainingJob: vi.fn(async () => ({ response: { jobId: 'remote-1' } })),
  getClient: () => ({ getJobStatus: remoteStatus, cancelJob: remoteCancel }),
};
const remoteStatus = vi.fn();
const remoteCancel = vi.fn(async () => ({}));

beforeAll(async () => {
  await setupTestDb();
  dir = mkdtempSync(join(tmpdir(), 'sy-containers-'));
  dataDir = join(dir, 'training');
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, 'my, set.jsonl'), 'the data');
  writeFileSync(join(dir, 'private.txt'), 'not for training');
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'docker'), DOCKER);
  chmodSync(join(dir, 'bin', 'docker'), 0o755);
  const logger = createNoopLogger();
  finetune = new FinetuneManager(
    getPool(),
    logger,
    join(dir, 'jobs'),
    undefined,
    undefined,
    () => ifran as unknown as IfranManager,
    [dataDir]
  );
  online = new OnlineUpdateManager({ pool: getPool(), logger, workDir: join(dir, 'online') });
});

afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await teardownTestDb();
});

beforeEach(async () => {
  await truncateAllTables();
  vi.clearAllMocks();
  vi.stubEnv('PATH', join(dir, 'bin') + delimiter + process.env.PATH);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function create(baseModel: string, more: Partial<FinetuneJobConfig> = {}) {
  return finetune.createJob({
    name: 'job',
    baseModel,
    adapterName: 'mine',
    datasetPath: 'my, set.jsonl',
    ...more,
  });
}

/** The job once it is in a state. */
const reaches = (id: string, status: string) =>
  vi.waitFor(
    async () => {
      const job = await finetune.getJob(id);
      expect(job?.status).toBe(status);
      return job!;
    },
    { timeout: 10_000, interval: 20 }
  );

describe('fine-tuning', () => {
  it('trains on a file of the training directory, and is complete when the container ends', async () => {
    const { id } = await create('fine', { learningRate: 0.001, warmupSteps: 5 });
    await finetune.startJob(id);
    expect(await finetune.getJob(id)).toMatchObject({ status: 'running' });

    const { adapterPath, errorMessage } = await reaches(id, 'complete');
    expect(errorMessage).toBeNull();
    const { config, mounts, data } = JSON.parse(
      readFileSync(join(adapterPath!, 'adapter.json'), 'utf8')
    );
    expect(data).toBe('the data');
    expect(config).toMatchObject({ learning_rate: 0.001, warmup_steps: 5 });
    expect(mounts).toContainEqual({
      source: join(dataDir, 'my, set.jsonl'),
      target: '/inputs/dataset/my, set.jsonl',
      readonly: true,
    });
  });

  it('goes on from a checkpoint of an earlier job', async () => {
    const checkpoint = join(dir, 'jobs', 'earlier', 'adapter', 'checkpoint-100');
    mkdirSync(checkpoint, { recursive: true });
    const { id } = await create('fine', { resumeFromCheckpoint: checkpoint });
    await finetune.startJob(id);
    const { adapterPath } = await reaches(id, 'complete');
    const { config, mounts } = JSON.parse(readFileSync(join(adapterPath!, 'adapter.json'), 'utf8'));
    expect(config.resume_from_checkpoint).toBe('/inputs/checkpoint/checkpoint-100');
    expect(mounts).toContainEqual(expect.objectContaining({ source: checkpoint }));
  });

  it('gives the container no other file of the machine', async () => {
    const { id } = await create('fine', { datasetPath: join(dir, 'private.txt') });
    await finetune.startJob(id);
    expect((await reaches(id, 'failed')).errorMessage).toContain('no such file');
  });

  it.each([
    ['broken', 'Container exited with code 1: CUDA out of memory'],
    ['no-image', 'Container exited with code 125: Unable to find image'],
  ])('has failed when the container fails (%s)', async (model, error) => {
    const { id } = await create(model);
    await finetune.startJob(id);
    expect(await reaches(id, 'failed')).toMatchObject({ errorMessage: error, adapterPath: null });
  });

  it('has failed on a machine without Docker, and the gateway goes on', async () => {
    vi.stubEnv('PATH', dataDir);
    const { id } = await create('fine');
    await expect(finetune.startJob(id)).rejects.toThrow('Docker cannot be started');
    expect(await finetune.getJob(id)).toMatchObject({
      status: 'failed',
      errorMessage: expect.stringContaining('ENOENT'),
    });
  });

  it.each(['slow', 'download', 'pulled'])(
    'ends the training that is cancelled (%s)',
    async (model) => {
      const { id } = await create(model);
      await finetune.startJob(id);
      const log = join(dir, 'jobs', `${id}.log`);
      await vi.waitFor(() => expect(readFileSync(log, 'utf8')).not.toBe(''), { timeout: 5_000 });

      expect(await finetune.cancelJob(id)).toBe(true);
      await vi.waitFor(() => expect(finetune['containers'].size).toBe(0), { timeout: 5_000 });
      expect(existsSync(join(dir, 'bin', `sy-finetune-${id}.pid`))).toBe(false);
      expect(await finetune.getJob(id)).toMatchObject({ status: 'cancelled', errorMessage: null });
    }
  );

  it('is started once, also when two gateways start it at once', async () => {
    const { id } = await create('slow');
    const other = new FinetuneManager(getPool(), createNoopLogger(), join(dir, 'jobs'));
    // Both see a job that is pending
    const pending = await finetune.getJob(id);
    for (const manager of [finetune, other]) {
      vi.spyOn(manager, 'getJob').mockResolvedValueOnce(pending);
    }
    await finetune.startJob(id);
    const container = join(dir, 'bin', `sy-finetune-${id}.pid`);
    await vi.waitFor(() => expect(existsSync(container)).toBe(true), { timeout: 5_000 });

    await expect(other.startJob(id)).rejects.toThrow('is not pending');
    expect(await finetune.getJob(id)).toMatchObject({ status: 'running', errorMessage: null });
    expect(existsSync(container)).toBe(true);
    await finetune.cancelJob(id);
  });

  it('ends the training that is cancelled while it is started', async () => {
    const { id } = await create('slow');
    const recordStart = finetune['_recordStart'].bind(finetune);
    vi.spyOn(finetune as never as { _recordStart: typeof recordStart }, '_recordStart')
      // Another gateway, which does not know the container yet
      .mockImplementationOnce(async (...args) => {
        const container = join(dir, 'bin', `sy-finetune-${id}.pid`);
        await vi.waitFor(() => expect(existsSync(container)).toBe(true), { timeout: 5_000 });
        const other = new FinetuneManager(getPool(), createNoopLogger(), join(dir, 'jobs'));
        expect(await other.cancelJob(id)).toBe(true);
        return recordStart(...args);
      });
    await finetune.startJob(id);
    await vi.waitFor(() => expect(finetune['containers'].size).toBe(0), { timeout: 5_000 });
    expect(await finetune.getJob(id)).toMatchObject({ status: 'cancelled', errorMessage: null });
  });

  it('ends the training that has begun just when it is cancelled', async () => {
    const { id } = await create('slow');
    const before = await finetune.getJob(id);
    await finetune.startJob(id);
    const container = join(dir, 'bin', `sy-finetune-${id}.pid`);
    await vi.waitFor(() => expect(existsSync(container)).toBe(true), { timeout: 5_000 });
    // Whoever looked before the start knows of no container
    const look = vi.spyOn(finetune, 'getJob').mockResolvedValue(before);
    expect(await finetune.cancelJob(id)).toBe(true);
    look.mockRestore();
    await vi.waitFor(() => expect(existsSync(container)).toBe(false), { timeout: 5_000 });
  });

  it('is done by Ifran when that is the backend', async () => {
    remoteStatus.mockResolvedValueOnce({ status: 'running' });
    remoteStatus.mockResolvedValue({ status: 'completed' });
    const { id } = await create('fine', { backend: 'ifran', datasetPath: '/remote/set.jsonl' });
    await finetune.startJob(id);
    expect(ifran.delegateTrainingJob).toHaveBeenCalledWith(
      expect.objectContaining({ datasetPath: '/remote/set.jsonl' }),
      { syJobId: id, syJobType: 'finetune' }
    );
    await reaches(id, 'complete');
    expect(existsSync(join(dir, 'jobs', id))).toBe(false);
  });

  it('is cancelled at Ifran too', async () => {
    remoteStatus.mockResolvedValue({ status: 'running' });
    const { id } = await create('fine', { backend: 'ifran' });
    await finetune.startJob(id);
    expect(await finetune.cancelJob(id)).toBe(true);
    expect(remoteCancel).toHaveBeenCalledWith('remote-1');
  });

  it('refuses a backend that there is not', async () => {
    await expect(create('fine', { backend: 'cloud' as never })).rejects.toThrow('cloud');
  });
});

describe('online updates', () => {
  const start = async () => {
    const { id } = await online.create({
      personalityId: '0198b2a0-0000-7000-8000-000000000001',
      adapterName: 'mine',
      conversationIds: ['c1'],
    });
    return { id, started: online.startJob(id) };
  };

  it('are completed when the container ends', async () => {
    const { id, started } = await start();
    await started;
    expect(await online.get(id)).toMatchObject({ status: 'running' });
    await vi.waitFor(
      async () => expect(await online.get(id)).toMatchObject({ status: 'completed' }),
      { timeout: 10_000 }
    );
    expect(existsSync(join(dir, 'online', id, 'adapter', 'adapter.json'))).toBe(true);
  });

  it('have failed on a machine without Docker', async () => {
    vi.stubEnv('PATH', dataDir);
    const { id, started } = await start();
    await expect(started).rejects.toThrow('Docker cannot be started');
    expect(await online.get(id)).toMatchObject({
      status: 'failed',
      errorMessage: expect.stringContaining('ENOENT'),
    });
  });
});
