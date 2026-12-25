/**
 * ConversationQualityScorer — background service that assigns quality scores
 * to conversations for use in priority-weighted distillation sampling.
 *
 * Score formula (starts at 0.5):
 *   - -0.15 per user message with a correction phrase
 *   - -0.10 * (injection_score - 0.5) when injection_score > 0.5
 *   - -0.10 * (0.4 - average sentiment) when that is below 0.4
 *   - Clamped to [0.0, 1.0]
 *
 * sy-core scores by the same formula. How a pipeline run ended is no part of
 * it: a run does not record which conversations it used.
 *
 * Lower score → higher priority in failure-first sampling mode.
 */

import type { Pool } from 'pg';
import type { SecureLogger } from '../logging/logger.js';
import { errorToString } from '../utils/errors.js';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface QualityScore {
  conversationId: string;
  qualityScore: number;
  signalSource: string;
  scoredAt: string;
}

// ── Constants ─────────────────────────────────────────────────────────────────

const CORRECTION_PHRASES = [
  "that's wrong",
  'try again',
  'no,',
  'incorrect',
  "that's not",
  'wrong answer',
];

const SCORE_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

// ── Scorer ────────────────────────────────────────────────────────────────────

export class ConversationQualityScorer {
  private intervalHandle: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly logger: SecureLogger
  ) {}

  /**
   * Score all conversations that don't yet have a quality record.
   * Returns the number of conversations scored.
   */
  async scoreNewConversations(pool: Pool): Promise<number> {
    // Find conversations with no existing quality record
    const { rows: unscored } = await pool.query<{ id: string }>(`
      SELECT c.id
      FROM   chat.conversations c
      LEFT   JOIN training.conversation_quality cq ON cq.conversation_id = c.id
      WHERE  cq.conversation_id IS NULL
      LIMIT  200
    `);

    if (unscored.length === 0) return 0;

    let scored = 0;

    for (const row of unscored) {
      try {
        const score = await this._computeScore(pool, row.id);
        const { rowCount } = await pool.query(
          `INSERT INTO training.conversation_quality
             (conversation_id, quality_score, signal_source, scored_at)
           VALUES ($1, $2, 'auto', NOW())
           ON CONFLICT (conversation_id) DO NOTHING`,
          [row.id, score]
        );
        scored += rowCount ?? 0; // 0: another run was faster
      } catch (err) {
        this.logger.warn(
          {
            conversationId: row.id,
            error: errorToString(err),
          },
          'ConversationQualityScorer: failed to score conversation'
        );
      }
    }

    this.logger.info({ scored }, 'ConversationQualityScorer: scored conversations');
    return scored;
  }

  /** Start the background scoring interval. */
  start(): void {
    if (this.intervalHandle) return;
    this.intervalHandle = setInterval(() => {
      void this.scoreNewConversations(this.pool).catch((err: unknown) => {
        this.logger.error(
          {
            error: errorToString(err),
          },
          'ConversationQualityScorer: interval error'
        );
      });
    }, SCORE_INTERVAL_MS);
  }

  /** Stop the background scoring interval. */
  stop(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  private async _computeScore(pool: Pool, conversationId: string): Promise<number> {
    let score = 0.5;

    // Penalty per correction phrase found in user messages
    const { rows: msgs } = await pool.query<{ content: string; injection_score: number | null }>(
      `SELECT content, injection_score
       FROM   chat.messages
       WHERE  conversation_id = $1
         AND  role = 'user'`,
      [conversationId]
    );

    for (const msg of msgs) {
      const lower = msg.content.toLowerCase();
      for (const phrase of CORRECTION_PHRASES) {
        if (lower.includes(phrase)) {
          score -= 0.15;
          break; // one penalty per message
        }
      }

      // Injection score penalty
      const inj = msg.injection_score ?? 0;
      if (inj > 0.5) {
        score -= 0.1 * (inj - 0.5);
      }
    }

    // Sentiment penalty — negative conversations get priority boost (Phase 96)
    const { rows: sentimentRows } = await pool.query<{ avg: number | null }>(
      `SELECT AVG(score) AS avg FROM analytics.turn_sentiments WHERE conversation_id = $1`,
      [conversationId]
    );
    const avgSentiment = sentimentRows[0]?.avg;
    if (avgSentiment != null && avgSentiment < 0.4) {
      score -= 0.1 * (0.4 - avgSentiment);
    }

    return Math.max(0.0, Math.min(1.0, score));
  }
}
