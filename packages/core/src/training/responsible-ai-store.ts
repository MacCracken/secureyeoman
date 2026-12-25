/**
 * Responsible AI Storage — Phase 130
 *
 * PgBaseStorage for cohort analyses, fairness reports, SHAP explanations,
 * and model cards. sy-core reads and writes the same model cards.
 */

import { PgBaseStorage } from '../storage/pg-base.js';
import { safeJsonParse } from '../utils/json.js';
import type {
  CohortAnalysis,
  FairnessReport,
  ShapExplanation,
  ModelCard,
} from '@secureyeoman/shared';

// ── Row types ───────────────────────────────────────────────────────

interface CohortRow {
  id: string;
  eval_run_id: string;
  dataset_id: string;
  dimension: string;
  slices: string;
  total_samples: number;
  overall_error_rate: number;
  created_at: string;
}

interface FairnessRow {
  id: string;
  eval_run_id: string;
  dataset_id: string;
  protected_attribute: string;
  groups: string;
  demographic_parity: number;
  equalized_odds: number;
  disparate_impact_ratio: number;
  passes_threshold: boolean;
  threshold: number;
  created_at: string;
}

interface ShapRow {
  id: string;
  eval_run_id: string | null;
  model_name: string;
  prompt: string;
  response: string;
  input_tokens: string;
  prediction_score: number | null;
  dimension: string | null;
  created_at: string;
}

interface ModelCardRow {
  id: string;
  personality_id: string;
  model_name: string;
  version: string | null;
  intended_use: string;
  limitations: string;
  ethical_considerations: string | null;
  training_data_summary: string | null;
  evaluation_results: string | null;
  fairness_assessment: string | null;
  deployed_at: Date | null;
  risk_classification: string | null;
  generated_by: string;
  created_at: string;
  updated_at: string;
}

// ── Row mappers ─────────────────────────────────────────────────────

function toCohortAnalysis(r: CohortRow): CohortAnalysis {
  return {
    id: r.id,
    evalRunId: r.eval_run_id,
    datasetId: r.dataset_id,
    dimension: r.dimension as CohortAnalysis['dimension'],
    slices: typeof r.slices === 'string' ? safeJsonParse(r.slices, []) : r.slices,
    totalSamples: r.total_samples,
    overallErrorRate: r.overall_error_rate,
    createdAt: Number(r.created_at),
  };
}

function toFairnessReport(r: FairnessRow): FairnessReport {
  return {
    id: r.id,
    evalRunId: r.eval_run_id,
    datasetId: r.dataset_id,
    protectedAttribute: r.protected_attribute,
    groups: typeof r.groups === 'string' ? safeJsonParse(r.groups, []) : r.groups,
    demographicParity: r.demographic_parity,
    equalizedOdds: r.equalized_odds,
    disparateImpactRatio: r.disparate_impact_ratio,
    passesThreshold: r.passes_threshold,
    threshold: r.threshold,
    createdAt: Number(r.created_at),
  };
}

function toShapExplanation(r: ShapRow): ShapExplanation {
  return {
    id: r.id,
    evalRunId: r.eval_run_id,
    modelName: r.model_name,
    prompt: r.prompt,
    response: r.response,
    inputTokens:
      typeof r.input_tokens === 'string' ? safeJsonParse(r.input_tokens, []) : r.input_tokens,
    predictionScore: r.prediction_score != null ? r.prediction_score : undefined,
    dimension: r.dimension ?? undefined,
    createdAt: Number(r.created_at),
  };
}

function toModelCard(r: ModelCardRow): ModelCard {
  const evaluationResults =
    r.evaluation_results != null
      ? typeof r.evaluation_results === 'string'
        ? (safeJsonParse(r.evaluation_results, null) as unknown as ModelCard['evaluationResults'])
        : r.evaluation_results
      : undefined;
  const fairnessAssessment =
    r.fairness_assessment != null
      ? typeof r.fairness_assessment === 'string'
        ? (safeJsonParse(r.fairness_assessment, null) as unknown as ModelCard['fairnessAssessment'])
        : r.fairness_assessment
      : undefined;
  return {
    id: r.id,
    personalityId: r.personality_id,
    modelName: r.model_name,
    version: r.version ?? undefined,
    intendedUse: r.intended_use,
    limitations: r.limitations,
    ethicalConsiderations: r.ethical_considerations ?? undefined,
    trainingDataSummary: safeJsonParse<ModelCard['trainingDataSummary']>(
      r.training_data_summary,
      undefined
    ),
    evaluationResults,
    fairnessAssessment,
    deployedAt: r.deployed_at?.toISOString(),
    riskClassification: (r.risk_classification as ModelCard['riskClassification']) ?? undefined,
    generatedBy: r.generated_by as ModelCard['generatedBy'],
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

// ── Storage class ───────────────────────────────────────────────────

export class ResponsibleAiStorage extends PgBaseStorage {
  // ── Cohort Analyses ─────────────────────────────────────────────

  async insertCohortAnalysis(a: CohortAnalysis): Promise<void> {
    await this.execute(
      `INSERT INTO responsible_ai.cohort_analyses
         (id, eval_run_id, dataset_id, dimension, slices, total_samples, overall_error_rate, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO NOTHING`,
      [
        a.id,
        a.evalRunId,
        a.datasetId,
        a.dimension,
        JSON.stringify(a.slices),
        a.totalSamples,
        a.overallErrorRate,
        a.createdAt,
      ]
    );
  }

  async getCohortAnalysis(id: string): Promise<CohortAnalysis | null> {
    const row = await this.queryOne<CohortRow>(
      'SELECT * FROM responsible_ai.cohort_analyses WHERE id = $1',
      [id]
    );
    return row ? toCohortAnalysis(row) : null;
  }

  async listCohortAnalyses(evalRunId: string): Promise<CohortAnalysis[]> {
    const rows = await this.queryMany<CohortRow>(
      'SELECT * FROM responsible_ai.cohort_analyses WHERE eval_run_id = $1 ORDER BY created_at DESC',
      [evalRunId]
    );
    return rows.map(toCohortAnalysis);
  }

  // ── Fairness Reports ────────────────────────────────────────────

  async insertFairnessReport(r: FairnessReport): Promise<void> {
    await this.execute(
      `INSERT INTO responsible_ai.fairness_reports
         (id, eval_run_id, dataset_id, protected_attribute, groups,
          demographic_parity, equalized_odds, disparate_impact_ratio,
          passes_threshold, threshold, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO NOTHING`,
      [
        r.id,
        r.evalRunId,
        r.datasetId,
        r.protectedAttribute,
        JSON.stringify(r.groups),
        r.demographicParity,
        r.equalizedOdds,
        r.disparateImpactRatio,
        r.passesThreshold,
        r.threshold,
        r.createdAt,
      ]
    );
  }

  async getFairnessReport(id: string): Promise<FairnessReport | null> {
    const row = await this.queryOne<FairnessRow>(
      'SELECT * FROM responsible_ai.fairness_reports WHERE id = $1',
      [id]
    );
    return row ? toFairnessReport(row) : null;
  }

  async listFairnessReports(evalRunId: string): Promise<FairnessReport[]> {
    const rows = await this.queryMany<FairnessRow>(
      'SELECT * FROM responsible_ai.fairness_reports WHERE eval_run_id = $1 ORDER BY created_at DESC',
      [evalRunId]
    );
    return rows.map(toFairnessReport);
  }

  // ── SHAP Explanations ──────────────────────────────────────────

  async insertShapExplanation(s: ShapExplanation): Promise<void> {
    await this.execute(
      `INSERT INTO responsible_ai.shap_explanations
         (id, eval_run_id, model_name, prompt, response, input_tokens, prediction_score, dimension, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO NOTHING`,
      [
        s.id,
        s.evalRunId ?? null,
        s.modelName,
        s.prompt,
        s.response,
        JSON.stringify(s.inputTokens),
        s.predictionScore ?? null,
        s.dimension ?? null,
        s.createdAt,
      ]
    );
  }

  async getShapExplanation(id: string): Promise<ShapExplanation | null> {
    const row = await this.queryOne<ShapRow>(
      'SELECT * FROM responsible_ai.shap_explanations WHERE id = $1',
      [id]
    );
    return row ? toShapExplanation(row) : null;
  }

  async listShapExplanations(opts: {
    evalRunId?: string;
    modelName?: string;
    limit?: number;
  }): Promise<ShapExplanation[]> {
    const conds: string[] = [];
    const vals: unknown[] = [];
    let idx = 1;
    if (opts.evalRunId) {
      conds.push(`eval_run_id = $${idx++}`);
      vals.push(opts.evalRunId);
    }
    if (opts.modelName) {
      conds.push(`model_name = $${idx++}`);
      vals.push(opts.modelName);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const limit = Math.min(opts.limit ?? 100, 500);
    vals.push(limit);
    const rows = await this.queryMany<ShapRow>(
      `SELECT * FROM responsible_ai.shap_explanations ${where} ORDER BY created_at DESC LIMIT $${idx}`,
      vals
    );
    return rows.map(toShapExplanation);
  }

  // ── Model Cards ────────────────────────────────────────────────

  async insertModelCard(card: ModelCard): Promise<void> {
    await this.execute(
      `INSERT INTO responsible_ai.model_cards
         (id, personality_id, model_name, version, intended_use, limitations, ethical_considerations,
          training_data_summary, evaluation_results, fairness_assessment, deployed_at,
          risk_classification, generated_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (id) DO UPDATE SET
         intended_use = EXCLUDED.intended_use,
         limitations = EXCLUDED.limitations,
         ethical_considerations = EXCLUDED.ethical_considerations,
         training_data_summary = EXCLUDED.training_data_summary,
         evaluation_results = EXCLUDED.evaluation_results,
         fairness_assessment = EXCLUDED.fairness_assessment,
         deployed_at = EXCLUDED.deployed_at,
         risk_classification = EXCLUDED.risk_classification,
         updated_at = EXCLUDED.updated_at`,
      [
        card.id,
        card.personalityId,
        card.modelName,
        card.version ?? null,
        card.intendedUse,
        card.limitations,
        card.ethicalConsiderations ?? null,
        card.trainingDataSummary ? JSON.stringify(card.trainingDataSummary) : null,
        card.evaluationResults ? JSON.stringify(card.evaluationResults) : null,
        card.fairnessAssessment ? JSON.stringify(card.fairnessAssessment) : null,
        card.deployedAt ?? null,
        card.riskClassification ?? null,
        card.generatedBy,
        card.createdAt,
        card.updatedAt,
      ]
    );
  }

  async getModelCard(id: string): Promise<ModelCard | null> {
    const row = await this.queryOne<ModelCardRow>(
      'SELECT * FROM responsible_ai.model_cards WHERE id = $1',
      [id]
    );
    return row ? toModelCard(row) : null;
  }

  async getModelCardByPersonality(personalityId: string): Promise<ModelCard | null> {
    const row = await this.queryOne<ModelCardRow>(
      'SELECT * FROM responsible_ai.model_cards WHERE personality_id = $1 ORDER BY updated_at DESC, id DESC LIMIT 1',
      [personalityId]
    );
    return row ? toModelCard(row) : null;
  }

  async listModelCards(opts?: { personalityId?: string; limit?: number }): Promise<ModelCard[]> {
    const conds: string[] = [];
    const vals: unknown[] = [];
    let idx = 1;
    if (opts?.personalityId) {
      conds.push(`personality_id = $${idx++}`);
      vals.push(opts.personalityId);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const limit = Math.min(opts?.limit ?? 50, 200);
    vals.push(limit);
    const rows = await this.queryMany<ModelCardRow>(
      `SELECT * FROM responsible_ai.model_cards ${where} ORDER BY updated_at DESC, id DESC LIMIT $${idx}`,
      vals
    );
    return rows.map(toModelCard);
  }
}
