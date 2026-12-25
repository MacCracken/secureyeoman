/**
 * FinetuneManager — orchestrates LoRA/QLoRA fine-tuning jobs via Docker.
 *
 * Each job:
 *   1. Writes a config JSON to a workspace directory
 *   2. Starts a Docker container (unsloth-trainer image) that reads the config
 *   3. Streams logs from the container
 *   4. On completion, records the adapter path and optionally registers with Ollama
 *
 * With the backend `ifran` an Ifran instance does the training instead.
 *
 * Jobs are stored in training.finetune_jobs (migration 061).
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Pool } from 'pg';
import type { SecureLogger } from '../logging/logger.js';
import type { AlertManager } from '../telemetry/alert-manager.js';
import { emitJobCompletion } from '../telemetry/job-completion-events.js';
import type { IfranManager } from '../integrations/ifran/ifran-manager.js';
import { errorToString } from '../utils/errors.js';
import { sleep } from '../utils/sleep.js';
import { startContainer, stopContainer, type TrainingContainer } from './training-container.js';

const IFRAN_POLL_INTERVAL_MS = 15_000;

// ── Types ────────────────────────────────────────────────────────────────────

export type FinetuneStatus = 'pending' | 'running' | 'complete' | 'failed' | 'cancelled';

export type TrainingMethod = 'sft' | 'dpo' | 'rlhf' | 'reward' | 'pretrain';

export type TrainingBackend = 'local' | 'ifran';

export interface FinetuneJobConfig {
  name: string;
  baseModel: string;
  adapterName: string;
  datasetPath: string;
  loraRank?: number;
  loraAlpha?: number;
  batchSize?: number;
  epochs?: number;
  vramBudgetGb?: number;
  image?: string;
  trainingMethod?: TrainingMethod;
  parentJobId?: string;
  numGpus?: number;
  learningRate?: number;
  warmupSteps?: number;
  checkpointSteps?: number;
  resumeFromCheckpoint?: string;
  rewardModelPath?: string;
  searchId?: string;
  /** Execute on local Docker (default) or delegate to a remote Ifran instance. */
  backend?: TrainingBackend;
}

export interface FinetuneJob {
  id: string;
  name: string;
  baseModel: string;
  adapterName: string;
  datasetPath: string;
  loraRank: number;
  loraAlpha: number;
  batchSize: number;
  epochs: number;
  vramBudgetGb: number;
  image: string;
  containerId: string | null;
  status: FinetuneStatus;
  adapterPath: string | null;
  errorMessage: string | null;
  createdAt: number;
  completedAt: number | null;
  trainingMethod: TrainingMethod;
  parentJobId: string | null;
  numGpus: number;
  learningRate: number | null;
  warmupSteps: number | null;
  checkpointSteps: number | null;
  resumeFromCheckpoint: string | null;
  rewardModelPath: string | null;
  searchId: string | null;
  backend: TrainingBackend;
  ifranDelegatedJobId: string | null;
}

interface JobEnd {
  status: 'complete' | 'failed' | 'cancelled';
  error?: string;
  /** Not with Ifran, which keeps the model. */
  adapterPath?: string;
}

// ── Storage helpers ───────────────────────────────────────────────────────────

function rowToJob(row: Record<string, unknown>): FinetuneJob {
  return {
    id: row.id as string,
    name: row.name as string,
    baseModel: row.base_model as string,
    adapterName: row.adapter_name as string,
    datasetPath: row.dataset_path as string,
    loraRank: (row.lora_rank as number) ?? 16,
    loraAlpha: (row.lora_alpha as number) ?? 32,
    batchSize: (row.batch_size as number) ?? 4,
    epochs: (row.epochs as number) ?? 3,
    vramBudgetGb: (row.vram_budget_gb as number) ?? 12,
    image: (row.image as string) ?? 'ghcr.io/secureyeoman/unsloth-trainer:latest',
    containerId: (row.container_id as string | null) ?? null,
    status: row.status as FinetuneStatus,
    adapterPath: (row.adapter_path as string | null) ?? null,
    errorMessage: (row.error_message as string | null) ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.getTime() : Date.now(),
    completedAt: row.completed_at instanceof Date ? row.completed_at.getTime() : null,
    trainingMethod: (row.training_method as TrainingMethod) ?? 'sft',
    parentJobId: (row.parent_job_id as string | null) ?? null,
    numGpus: (row.num_gpus as number) ?? 1,
    learningRate: (row.learning_rate as number | null) ?? null,
    warmupSteps: (row.warmup_steps as number | null) ?? null,
    checkpointSteps: (row.checkpoint_steps as number | null) ?? null,
    resumeFromCheckpoint: (row.resume_from_checkpoint as string | null) ?? null,
    rewardModelPath: (row.reward_model_path as string | null) ?? null,
    searchId: (row.search_id as string | null) ?? null,
    backend: (row.backend as TrainingBackend) ?? 'local',
    ifranDelegatedJobId: (row.ifran_delegated_job_id as string | null) ?? null,
  };
}

// ── Manager ───────────────────────────────────────────────────────────────────

export class FinetuneManager {
  private readonly workDir: string;
  private readonly onJobComplete?: (jobId: string, job: FinetuneJob) => Promise<void>;
  /** The containers that this process started. */
  private readonly containers = new Map<string, TrainingContainer>();

  constructor(
    private readonly pool: Pool,
    private readonly logger: SecureLogger,
    workDir = '/tmp/secureyeoman-finetune',
    onJobComplete?: (jobId: string, job: FinetuneJob) => Promise<void>,
    private readonly getAlertManager?: () => AlertManager | null,
    private readonly getIfranManager?: () => IfranManager | null,
    /** Where the data for the training may lie; a relative path starts in the first. */
    private readonly dataDirs: string[] = []
  ) {
    this.workDir = workDir;
    this.onJobComplete = onJobComplete;
  }

  // ── CRUD ───────────────────────────────────────────────────────────────────

  async createJob(cfg: FinetuneJobConfig): Promise<FinetuneJob> {
    const id = randomUUID();
    const {
      name,
      baseModel,
      adapterName,
      datasetPath,
      loraRank = 16,
      loraAlpha = 32,
      batchSize = 4,
      epochs = 3,
      vramBudgetGb = 12,
      image = 'ghcr.io/secureyeoman/unsloth-trainer:latest',
      trainingMethod = 'sft',
      parentJobId,
      numGpus = 1,
      learningRate,
      warmupSteps,
      checkpointSteps,
      resumeFromCheckpoint,
      rewardModelPath,
      searchId,
      backend = 'local',
    } = cfg;
    if (backend !== 'local' && backend !== 'ifran') {
      throw new Error(`Unknown training backend: ${String(backend)}`);
    }

    const { rows } = await this.pool.query<Record<string, unknown>>(
      `INSERT INTO training.finetune_jobs
         (id, name, base_model, adapter_name, dataset_path,
          lora_rank, lora_alpha, batch_size, epochs, vram_budget_gb, image,
          training_method, parent_job_id, num_gpus, learning_rate, warmup_steps,
          checkpoint_steps, resume_from_checkpoint, reward_model_path, search_id, backend)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
       RETURNING *`,
      [
        id,
        name,
        baseModel,
        adapterName,
        datasetPath,
        loraRank,
        loraAlpha,
        batchSize,
        epochs,
        vramBudgetGb,
        image,
        trainingMethod,
        parentJobId ?? null,
        numGpus,
        learningRate ?? null,
        warmupSteps ?? null,
        checkpointSteps ?? null,
        resumeFromCheckpoint ?? null,
        rewardModelPath ?? null,
        searchId ?? null,
        backend,
      ]
    );
    return rowToJob(rows[0]!);
  }

  async listJobs(): Promise<FinetuneJob[]> {
    const { rows } = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM training.finetune_jobs ORDER BY created_at DESC LIMIT 100`
    );
    return rows.map(rowToJob);
  }

  async getJob(id: string): Promise<FinetuneJob | null> {
    const { rows } = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM training.finetune_jobs WHERE id = $1`,
      [id]
    );
    return rows.length ? rowToJob(rows[0]!) : null;
  }

  async cancelJob(id: string): Promise<boolean> {
    // First, so that the end of the training is not taken for a failure. A job without a
    // container is not begun, or just being started: `_recordStart` then ends it.
    const { rows } = await this.pool.query<Record<string, unknown>>(
      `UPDATE training.finetune_jobs SET status='cancelled', completed_at=NOW()
       WHERE id=$1 AND status IN ('pending','running')
       RETURNING *`,
      [id]
    );
    if (!rows.length) return false;

    const { backend, containerId } = rowToJob(rows[0]!);
    const ifranJobId = backend === 'ifran' ? containerId?.replace(/^ifran:/, '') : undefined;
    if (ifranJobId) {
      await this.getIfranManager?.()
        ?.getClient()
        .cancelJob(ifranJobId)
        .catch((err: unknown) => {
          this.logger.warn({ jobId: id, error: errorToString(err) }, 'Ifran did not cancel');
        });
    } else if (containerId) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(containerId)) {
        throw new Error(`Invalid container ID: ${containerId}`);
      }
      const container = this.containers.get(id);
      await (container ? container.stop() : stopContainer(containerId));
    }
    return true;
  }

  async deleteJob(id: string): Promise<boolean> {
    await this.cancelJob(id);
    const { rowCount } = await this.pool.query(`DELETE FROM training.finetune_jobs WHERE id=$1`, [
      id,
    ]);
    return (rowCount ?? 0) > 0;
  }

  // ── Docker execution ───────────────────────────────────────────────────────

  /**
   * Start a fine-tuning job. Returns when the training has begun, which then goes on in the
   * background; a job that cannot be started has failed.
   */
  async startJob(jobId: string): Promise<void> {
    const job = await this.getJob(jobId);
    if (!job) throw new Error(`Finetune job not found: ${jobId}`);
    if (job.status !== 'pending') {
      throw new Error(`Job ${jobId} is not pending (status=${job.status})`);
    }
    // Taken before anything is started, as its container can only be there once: a second start,
    // perhaps by another gateway, would otherwise end the training of the first
    const { rowCount } = await this.pool.query(
      `UPDATE training.finetune_jobs SET status='running' WHERE id=$1 AND status='pending'`,
      [jobId]
    );
    if (!rowCount) throw new Error(`Job ${jobId} is not pending, somebody has just started it`);

    try {
      await (job.backend === 'ifran' ? this._startIfranJob(job) : this._startContainer(job));
    } catch (err) {
      await this._recordEnd(jobId, { status: 'failed', error: errorToString(err) });
      throw err;
    }
  }

  private async _startContainer(job: FinetuneJob): Promise<void> {
    const jobId = job.id;
    const jobDir = join(this.workDir, jobId);
    const adapterDir = join(jobDir, 'adapter');
    mkdirSync(adapterDir, { recursive: true, mode: 0o700 });

    const inputs: { source: string; target: string }[] = [];
    /** Where the container finds a file or directory. Its image, or a hub, can have others. */
    const inContainer = (name: string, path: string): string => {
      const source = this.findData(path);
      if (!source) return path;
      const target = `/inputs/${name}/${basename(source).replaceAll('"', '_')}`;
      inputs.push({ source, target });
      return target;
    };

    const configPath = join(jobDir, 'config.json');
    const trainConfig: Record<string, unknown> = {
      base_model: job.baseModel,
      adapter_name: job.adapterName,
      dataset_path: inContainer('dataset', job.datasetPath),
      output_dir: '/workspace/adapter',
      lora_rank: job.loraRank,
      lora_alpha: job.loraAlpha,
      batch_size: job.batchSize,
      epochs: job.epochs,
      vram_budget_gb: job.vramBudgetGb,
      training_method: job.trainingMethod,
    };
    if (job.learningRate != null) trainConfig.learning_rate = job.learningRate;
    if (job.warmupSteps != null) trainConfig.warmup_steps = job.warmupSteps;
    if (job.checkpointSteps != null) trainConfig.checkpoint_steps = job.checkpointSteps;
    if (job.resumeFromCheckpoint) {
      trainConfig.resume_from_checkpoint = inContainer('checkpoint', job.resumeFromCheckpoint);
    }
    if (job.rewardModelPath) {
      trainConfig.reward_model_path = inContainer('reward_model', job.rewardModelPath);
    }
    writeFileSync(configPath, JSON.stringify(trainConfig, null, 2));

    // Build GPU argument for multi-GPU support
    const gpus =
      job.numGpus > 1
        ? `"device=${Array.from({ length: job.numGpus }, (_, i) => i).join(',')}"`
        : 'all';

    const containerId = `sy-finetune-${jobId}`;
    const image = this._selectImage(job);
    const container = await startContainer({
      name: containerId,
      image,
      gpus,
      workspace: jobDir,
      inputs,
      logPath: `${jobDir}.log`,
    });
    this.containers.set(jobId, container);
    if (!(await this._recordStart(jobId, containerId))) await container.stop();
    this.logger.info({ jobId, containerId, image }, 'Finetune job started');

    this._watch(
      jobId,
      container.ended.then((error) => {
        this.containers.delete(jobId);
        return error
          ? { status: 'failed', error }
          : { status: 'complete', adapterPath: adapterDir };
      })
    );
  }

  /** The place of a file or directory in one of the directories for training data, or null. */
  findData(path: string): string | null {
    const dirs = [...this.dataDirs, this.workDir];
    try {
      const real = realpathSync(resolve(dirs[0]!, path));
      return dirs.some((dir) => real.startsWith(realpathSync(dir) + sep)) ? real : null;
    } catch {
      return null;
    }
  }

  /** False if somebody has cancelled it meanwhile. */
  private async _recordStart(
    jobId: string,
    containerId: string,
    delegatedJobId?: string
  ): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE training.finetune_jobs
       SET container_id=$1, ifran_delegated_job_id=$2
       WHERE id=$3 AND status='running'`,
      [containerId, delegatedJobId ?? null, jobId]
    );
    return (rowCount ?? 0) > 0;
  }

  /** Record how the training ends, in the background. */
  private _watch(jobId: string, ended: Promise<JobEnd>): void {
    ended
      .then((end) => this._recordEnd(jobId, end))
      .catch((err: unknown) => {
        this.logger.error({ jobId, error: errorToString(err) }, 'Finetune watcher error');
      });
  }

  private async _recordEnd(jobId: string, { status, error, adapterPath }: JobEnd): Promise<void> {
    const { rowCount } = await this.pool.query(
      `UPDATE training.finetune_jobs
       SET status=$1, error_message=$2, adapter_path=$3, completed_at=NOW()
       WHERE id=$4 AND status IN ('pending','running')`,
      [status, error ?? null, adapterPath ?? null, jobId]
    );
    // Somebody has cancelled or deleted it
    if (!rowCount || status === 'cancelled') return;

    if (status === 'complete') this.logger.info({ jobId }, 'Finetune job completed');
    else this.logger.error({ jobId, error }, 'Finetune job failed');
    emitJobCompletion(
      this.getAlertManager?.() ?? null,
      { jobType: 'finetune', status: status === 'complete' ? 'completed' : 'failed', jobId },
      this.logger
    );
    const job = status === 'complete' && this.onJobComplete ? await this.getJob(jobId) : null;
    if (job) {
      this.onJobComplete!(jobId, job).catch((err: unknown) => {
        this.logger.error({ jobId, error: errorToString(err) }, 'onJobComplete callback failed');
      });
    }
  }

  /**
   * Stream Docker logs for a job as an AsyncGenerator.
   */
  async *streamLogs(jobId: string): AsyncGenerator<string> {
    const job = await this.getJob(jobId);
    if (!job?.containerId || job.backend === 'ifran') {
      throw new Error(`No container for job ${jobId}`);
    }

    const child = spawn('docker', ['logs', '--follow', job.containerId], { stdio: 'pipe' });

    const lines: string[] = [];
    let resolve: (() => void) | null = null;
    let done = false;
    let failure: Error | null = null;

    function enqueue(data: Buffer) {
      for (const line of data.toString().split('\n')) {
        if (line) lines.push(line);
      }
      resolve?.();
    }

    child.stdout?.on('data', enqueue);
    child.stderr?.on('data', enqueue);
    child.on('close', () => {
      done = true;
      resolve?.();
    });
    child.on('error', (err) => {
      failure = new Error(`Docker cannot be started: ${err.message}`, { cause: err });
      resolve?.();
    });

    try {
      while (true) {
        while (lines.length > 0) {
          yield lines.shift()!;
        }
        if (failure) throw failure as Error;
        if (done) break;
        await new Promise<void>((r) => {
          resolve = r;
        });
      }
    } finally {
      child.stdout?.off('data', enqueue);
      child.stderr?.off('data', enqueue);
      child.removeAllListeners('close');
      if (!child.killed) {
        child.kill();
      }
    }
  }

  /**
   * Select Docker image based on training method.
   */
  private _selectImage(job: FinetuneJob): string {
    switch (job.trainingMethod) {
      case 'dpo':
        return 'ghcr.io/secureyeoman/dpo-trainer:latest';
      case 'rlhf':
        return 'ghcr.io/secureyeoman/rlhf-trainer:latest';
      case 'reward':
        return 'ghcr.io/secureyeoman/reward-trainer:latest';
      default:
        return job.image;
    }
  }

  /**
   * Start a DPO training job. Requires preference pairs exported to disk.
   */
  async startDpoJob(cfg: Omit<FinetuneJobConfig, 'trainingMethod'>): Promise<FinetuneJob> {
    const job = await this.createJob({ ...cfg, trainingMethod: 'dpo' });
    await this.startJob(job.id);
    return (await this.getJob(job.id))!;
  }

  /**
   * Start an RLHF training job. Requires a reward model path.
   */
  async startRlhfJob(
    cfg: Omit<FinetuneJobConfig, 'trainingMethod'> & { rewardModelPath: string }
  ): Promise<FinetuneJob> {
    const job = await this.createJob({ ...cfg, trainingMethod: 'rlhf' });
    await this.startJob(job.id);
    return (await this.getJob(job.id))!;
  }

  /**
   * Start a reward model training job from preference pairs.
   */
  async startRewardJob(cfg: Omit<FinetuneJobConfig, 'trainingMethod'>): Promise<FinetuneJob> {
    const job = await this.createJob({ ...cfg, trainingMethod: 'reward' });
    await this.startJob(job.id);
    return (await this.getJob(job.id))!;
  }

  /**
   * Delegate a job to a remote Ifran instance instead of running Docker locally.
   */
  private async _startIfranJob(job: FinetuneJob): Promise<void> {
    const ifran = this.getIfranManager?.();
    if (!ifran?.isAvailable()) {
      throw new Error('Ifran backend requested but no healthy Ifran instance is available');
    }

    const { response, delegatedJob } = await ifran.delegateTrainingJob(
      {
        baseModel: job.baseModel,
        datasetPath: job.datasetPath,
        method: job.trainingMethod,
        configJson: JSON.stringify({
          lora_rank: job.loraRank,
          lora_alpha: job.loraAlpha,
          batch_size: job.batchSize,
          epochs: job.epochs,
          learning_rate: job.learningRate,
          warmup_steps: job.warmupSteps,
        }),
      },
      { syJobId: job.id, syJobType: 'finetune' }
    );

    if (!(await this._recordStart(job.id, `ifran:${response.jobId}`, delegatedJob?.id))) {
      await ifran.getClient().cancelJob(response.jobId);
    }
    this.logger.info(
      { jobId: job.id, ifranJobId: response.jobId },
      'Finetune job delegated to Ifran'
    );
    this._watch(job.id, this._ifranJobEnd(job.id, response.jobId));
  }

  private async _ifranJobEnd(jobId: string, ifranJobId: string): Promise<JobEnd> {
    while (true) {
      await sleep(IFRAN_POLL_INTERVAL_MS);
      // Not if somebody has cancelled it, or if Ifran cannot be reached just now
      if ((await this.getJob(jobId))?.status !== 'running') return { status: 'cancelled' };
      const job = await this.getIfranManager?.()
        ?.getClient()
        .getJobStatus(ifranJobId)
        .catch((err: unknown) => {
          this.logger.warn({ jobId, error: errorToString(err) }, 'Ifran job status not read');
        });
      if (job?.status === 'completed') return { status: 'complete' };
      if (job?.status === 'failed' || job?.status === 'cancelled') {
        return { status: job.status, error: job.error ?? `Ifran job ${job.status}` };
      }
    }
  }

  /**
   * Register a completed adapter with Ollama via `ollama create`.
   */
  async registerWithOllama(jobId: string, ollamaBaseUrl: string): Promise<void> {
    const job = await this.getJob(jobId);
    if (!job) throw new Error(`Job ${jobId} not found`);
    if (job.status !== 'complete') {
      throw new Error(`Job ${jobId} is not complete (status=${job.status})`);
    }
    if (!job.adapterPath) throw new Error(`Job ${jobId} has no adapter path`);

    // Write a minimal Modelfile
    const modelfile = `FROM ${job.baseModel}\nADAPTER ${job.adapterPath}\n`;
    const modelfilePath = join(job.adapterPath, 'Modelfile');
    writeFileSync(modelfilePath, modelfile, { mode: 0o600 });

    if (!/^[a-zA-Z0-9_-]+$/.test(job.adapterName)) {
      throw new Error(`Invalid adapter name: ${job.adapterName}`);
    }
    await promisify(execFile)('ollama', ['create', job.adapterName, '-f', modelfilePath], {
      env: { ...process.env, OLLAMA_HOST: ollamaBaseUrl },
    });

    this.logger.info(
      {
        jobId,
        adapterName: job.adapterName,
      },
      'Adapter registered with Ollama'
    );
  }
}
