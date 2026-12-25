/**
 * BatchInferenceManager — creates batch jobs, processes prompts with limited
 * concurrency, calls AIClient.chat() per prompt, tracks progress.
 */

import type { Pool } from 'pg';
import type { SecureLogger } from '../logging/logger.js';
import type { AIClient } from './client.js';
import type { BatchInferenceJob, BatchPrompt, BatchResult } from '@secureyeoman/shared';

function rowToJob(row: Record<string, unknown>): BatchInferenceJob {
  return {
    id: row.id as string,
    name: (row.name as string) ?? null,
    prompts: (row.prompts as BatchPrompt[]) ?? [],
    concurrency: (row.concurrency as number) ?? 5,
    status: row.status as BatchInferenceJob['status'],
    results: (row.results as BatchResult[]) ?? [],
    totalPrompts: (row.total_prompts as number) ?? 0,
    completedPrompts: (row.completed_prompts as number) ?? 0,
    failedPrompts: (row.failed_prompts as number) ?? 0,
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? ''),
    completedAt: row.completed_at instanceof Date ? row.completed_at.toISOString() : null,
    createdBy: (row.created_by as string) ?? null,
  };
}

export interface BatchInferenceManagerDeps {
  pool: Pool;
  logger: SecureLogger;
  /** Asked for each prompt: another model gets another client. */
  getAIClient: () => AIClient | null;
  maxConcurrency?: number;
}

export class BatchInferenceManager {
  private readonly maxConcurrency: number;

  constructor(private readonly deps: BatchInferenceManagerDeps) {
    this.maxConcurrency = deps.maxConcurrency ?? 5;
  }

  async createJob(data: {
    name?: string;
    prompts: BatchPrompt[];
    concurrency?: number;
    createdBy?: string;
  }): Promise<BatchInferenceJob> {
    const concurrency = Math.min(data.concurrency ?? this.maxConcurrency, this.maxConcurrency);
    const { rows } = await this.deps.pool.query<Record<string, unknown>>(
      `INSERT INTO ai.batch_inference_jobs
         (name, prompts, concurrency, total_prompts, created_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [
        data.name ?? null,
        JSON.stringify(data.prompts),
        concurrency,
        data.prompts.length,
        data.createdBy ?? null,
      ]
    );
    return rowToJob(rows[0]!);
  }

  async getJob(id: string): Promise<BatchInferenceJob | null> {
    // As text, so that an id which is no UUID is not found instead of an error
    const { rows } = await this.deps.pool.query<Record<string, unknown>>(
      `SELECT * FROM ai.batch_inference_jobs WHERE id::text = $1`,
      [id]
    );
    return rows[0] ? rowToJob(rows[0]) : null;
  }

  async listJobs(): Promise<BatchInferenceJob[]> {
    const { rows } = await this.deps.pool.query<Record<string, unknown>>(
      `SELECT * FROM ai.batch_inference_jobs ORDER BY created_at DESC LIMIT 100`
    );
    return rows.map(rowToJob);
  }

  async cancelJob(id: string): Promise<boolean> {
    const { rowCount } = await this.deps.pool.query(
      `UPDATE ai.batch_inference_jobs SET status='cancelled', completed_at=NOW()
       WHERE id::text=$1 AND status IN ('pending','running')`,
      [id]
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * Execute batch job. Processes prompts with limited concurrency.
   * Updates progress in DB as prompts complete.
   */
  async executeJob(jobId: string): Promise<void> {
    const job = await this.getJob(jobId);
    if (!job) throw new Error(`Batch job not found: ${jobId}`);
    if (job.status !== 'pending') throw new Error(`Batch job ${jobId} is not pending`);

    await this.deps.pool.query(`UPDATE ai.batch_inference_jobs SET status='running' WHERE id=$1`, [
      jobId,
    ]);

    const results: BatchResult[] = [];
    let completed = 0;
    let failed = 0;

    const queue = [...job.prompts];

    const processPrompt = async (prompt: BatchPrompt): Promise<void> => {
      const start = Date.now();
      try {
        const aiClient = this.deps.getAIClient();
        if (!aiClient) throw new Error('No AI client');
        const response = await aiClient.chat(
          {
            messages: [
              ...(prompt.systemPrompt
                ? [{ role: 'system' as const, content: prompt.systemPrompt }]
                : []),
              { role: 'user' as const, content: prompt.prompt },
            ],
            stream: false,
          },
          { source: 'batch', jobId }
        );
        completed++;
        results.push({
          promptId: prompt.id,
          response: response.content,
          latencyMs: Date.now() - start,
        });
      } catch (err) {
        failed++;
        results.push({
          promptId: prompt.id,
          error: err instanceof Error ? err.message : String(err),
          latencyMs: Date.now() - start,
        });
      }

      // Update progress periodically (every 10 prompts or at end)
      if ((completed + failed) % 10 === 0 || completed + failed >= job.totalPrompts) {
        await this.deps.pool
          .query(
            `UPDATE ai.batch_inference_jobs
           SET completed_prompts=$1, failed_prompts=$2, results=$3
           WHERE id=$4`,
            [completed, failed, JSON.stringify(results), jobId]
          )
          .catch(() => {
            /* ignore progress update failures */
          });
      }
    };

    // Each worker takes the next prompt when it is done with one
    const worker = async (): Promise<void> => {
      for (let prompt = queue.shift(); prompt; prompt = queue.shift()) {
        const { rows } = await this.deps.pool.query<{ status: string }>(
          `SELECT status FROM ai.batch_inference_jobs WHERE id=$1`,
          [jobId]
        );
        if (rows[0]?.status === 'cancelled') return;
        await processPrompt(prompt);
      }
    };
    const concurrency = Math.max(1, Math.min(job.concurrency, this.maxConcurrency));
    await Promise.all(Array.from({ length: concurrency }, worker));

    // Final update. A job that was cancelled meanwhile stays cancelled
    const finalStatus = failed > 0 && completed === 0 ? 'failed' : 'completed';
    await this.deps.pool.query(
      `UPDATE ai.batch_inference_jobs
       SET status=$1, completed_prompts=$2, failed_prompts=$3, results=$4, completed_at=NOW()
       WHERE id=$5 AND status='running'`,
      [finalStatus, completed, failed, JSON.stringify(results), jobId]
    );

    this.deps.logger.info({ jobId, completed, failed }, 'Batch inference job completed');
  }
}
