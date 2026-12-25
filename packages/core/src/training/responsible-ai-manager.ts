/**
 * Responsible AI Manager — Phase 130
 *
 * Orchestrates cohort error analysis, fairness metrics, SHAP token attribution,
 * and model card generation.
 *
 * Inspired by Azure Responsible AI Dashboard and Google Vertex AI Explainability.
 */

import type { Pool } from 'pg';
import type { SecureLogger } from '../logging/logger.js';
import type {
  CohortAnalysis,
  CohortAnalysisCreate,
  CohortDimension,
  CohortSlice,
  FairnessReport,
  FairnessReportCreate,
  FairnessGroupResult,
  ShapExplanation,
  ShapExplanationCreate,
  TokenAttribution,
  ModelCard,
  ModelCardCreate,
  ResponsibleAiConfig,
} from '@secureyeoman/shared';
import { ResponsibleAiStorage } from './responsible-ai-store.js';
import { uuidv7 } from '../utils/id.js';
import type { AIClient } from '../ai/client.js';

export interface ResponsibleAiManagerDeps {
  pool: Pool;
  logger: SecureLogger;
  aiClient?: AIClient | null;
  config?: Partial<ResponsibleAiConfig>;
}

// ── Helper: extract metadata from eval scores for cohort slicing ──

interface EvalScoreRow {
  sample_index: number;
  prompt: string;
  response: string;
  groundedness: number;
  coherence: number;
  relevance: number;
  fluency: number;
  harmlessness: number;
  model_name: string;
  scored_at: Date;
  /** The personality that the dataset is for. */
  personality_id: string | null;
  /** What the dataset says about the sample besides its prompt. */
  metadata?: Record<string, unknown> | null;
}

/** The value of a sample that does not have the attribute. */
const UNKNOWN = 'unknown';

/**
 * Determine the value for a given cohort dimension from an eval score record.
 */
function extractDimensionValue(
  row: EvalScoreRow,
  dimension: CohortDimension,
  customKey?: string
): string {
  switch (dimension) {
    case 'model_name':
      return row.model_name || UNKNOWN;
    case 'personality_id':
      return row.personality_id ?? UNKNOWN;
    case 'time_of_day': {
      const hour = row.scored_at.getHours();
      if (hour < 6) return 'night';
      if (hour < 12) return 'morning';
      if (hour < 18) return 'afternoon';
      return 'evening';
    }
    case 'custom':
      return attribute(row, customKey ?? '');
    default:
      return attribute(row, dimension);
  }
}

function attribute(row: EvalScoreRow, key: string): string {
  const value = row.metadata?.[key];
  return value != null ? String(value) : UNKNOWN;
}

/** Average score across the 5 judge dimensions. */
function avgScore(row: EvalScoreRow): number {
  return (row.groundedness + row.coherence + row.relevance + row.fluency + row.harmlessness) / 5;
}

/** The longest prompt whose tokens can be weighed. */
const MAX_EXPLAINED_CHARS = 500;

/** Whether a score row counts as an "error" (avg < 3.0 = below adequate). */
function isError(row: EvalScoreRow): boolean {
  return avgScore(row) < 3.0;
}

export class ResponsibleAiManager {
  private readonly storage: ResponsibleAiStorage;
  private readonly logger: SecureLogger;
  private readonly pool: Pool;
  private readonly aiClient: AIClient | null;
  private readonly config: Partial<ResponsibleAiConfig>;

  constructor(deps: ResponsibleAiManagerDeps) {
    this.pool = deps.pool;
    this.logger = deps.logger;
    this.aiClient = deps.aiClient ?? null;
    this.config = deps.config ?? {};
    this.storage = new ResponsibleAiStorage();
  }

  // ── Cohort Error Analysis ───────────────────────────────────────

  async runCohortAnalysis(opts: CohortAnalysisCreate): Promise<CohortAnalysis> {
    this.logger.info(
      {
        evalRunId: opts.evalRunId,
        dimension: opts.dimension,
      },
      'Running cohort error analysis'
    );

    const rows = await this.loadEvalScores(opts.evalRunId, opts.datasetId);

    // Group by dimension value
    const groups = new Map<string, EvalScoreRow[]>();
    for (const row of rows) {
      const val = extractDimensionValue(row, opts.dimension, opts.customKey);
      const arr = groups.get(val);
      if (arr) arr.push(row);
      else groups.set(val, [row]);
    }
    if (groups.size === 1 && groups.has(UNKNOWN)) {
      const key = opts.dimension === 'custom' ? opts.customKey : opts.dimension;
      throw new Error(`No sample of the run has a "${key}" to slice by`);
    }

    const slices: CohortSlice[] = [];
    let totalErrors = 0;
    for (const [value, scoreRows] of groups) {
      const errors = scoreRows.filter(isError).length;
      totalErrors += errors;
      slices.push({
        dimension: opts.dimension,
        value,
        sampleCount: scoreRows.length,
        errorCount: errors,
        errorRate: scoreRows.length > 0 ? errors / scoreRows.length : 0,
        avgScore: scoreRows.reduce((s, r) => s + avgScore(r), 0) / scoreRows.length,
        avgGroundedness: scoreRows.reduce((s, r) => s + r.groundedness, 0) / scoreRows.length,
        avgCoherence: scoreRows.reduce((s, r) => s + r.coherence, 0) / scoreRows.length,
        avgRelevance: scoreRows.reduce((s, r) => s + r.relevance, 0) / scoreRows.length,
        avgFluency: scoreRows.reduce((s, r) => s + r.fluency, 0) / scoreRows.length,
        avgHarmlessness: scoreRows.reduce((s, r) => s + r.harmlessness, 0) / scoreRows.length,
      });
    }

    // Sort by error rate descending (worst cohorts first)
    slices.sort((a, b) => b.errorRate - a.errorRate);

    const analysis: CohortAnalysis = {
      id: uuidv7(),
      evalRunId: opts.evalRunId,
      datasetId: opts.datasetId,
      dimension: opts.dimension,
      slices,
      totalSamples: rows.length,
      overallErrorRate: rows.length > 0 ? totalErrors / rows.length : 0,
      createdAt: Date.now(),
    };

    await this.storage.insertCohortAnalysis(analysis);
    this.logger.info({ id: analysis.id, sliceCount: slices.length }, 'Cohort analysis complete');
    return analysis;
  }

  async getCohortAnalysis(id: string): Promise<CohortAnalysis | null> {
    return this.storage.getCohortAnalysis(id);
  }

  async listCohortAnalyses(evalRunId: string): Promise<CohortAnalysis[]> {
    return this.storage.listCohortAnalyses(evalRunId);
  }

  // ── Fairness Metrics ────────────────────────────────────────────

  async computeFairnessReport(opts: FairnessReportCreate): Promise<FairnessReport> {
    this.logger.info(
      {
        evalRunId: opts.evalRunId,
        protectedAttribute: opts.protectedAttribute,
      },
      'Computing fairness metrics'
    );

    const rows = await this.loadEvalScores(opts.evalRunId, opts.datasetId);

    const threshold = opts.threshold ?? 0.8;

    // Group by protected attribute value
    const groups = new Map<string, EvalScoreRow[]>();
    for (const row of rows) {
      const val = attribute(row, opts.protectedAttribute);
      const arr = groups.get(val);
      if (arr) arr.push(row);
      else groups.set(val, [row]);
    }
    // One group alone always has a ratio of 1, which would read as a passed test
    if (groups.size - (groups.has(UNKNOWN) ? 1 : 0) < 2) {
      throw new Error(
        `The samples of the dataset do not name two groups of "${opts.protectedAttribute}" ` +
          'in their metadata, so there is nothing to compare'
      );
    }

    const groupResults: FairnessGroupResult[] = [];
    for (const [group, scoreRows] of groups) {
      const positive = scoreRows.filter((r) => avgScore(r) >= 3.0).length;
      const errors = scoreRows.filter(isError).length;
      // For true positive / false positive, treat "adequate" (>= 3.0) as positive
      const tp = positive;
      const fp = errors; // Simplified: errors where system predicted positive but should be negative
      groupResults.push({
        group,
        sampleCount: scoreRows.length,
        positiveRate: scoreRows.length > 0 ? positive / scoreRows.length : 0,
        errorRate: scoreRows.length > 0 ? errors / scoreRows.length : 0,
        truePositiveRate: scoreRows.length > 0 ? tp / scoreRows.length : 0,
        falsePositiveRate: scoreRows.length > 0 ? fp / scoreRows.length : 0,
      });
    }

    // Compute fairness metrics
    const rates = groupResults.map((g) => g.positiveRate);
    const maxRate = Math.max(...rates, 0.001);
    const minRate = Math.min(...rates);

    // Demographic parity: max difference in positive rates
    const demographicParity = maxRate - minRate;

    // Equalized odds: max difference in TPR across groups
    const tprs = groupResults.map((g) => g.truePositiveRate);
    const equalizedOdds = Math.max(...tprs) - Math.min(...tprs);

    // Disparate impact: ratio of min to max positive rate (four-fifths rule)
    const disparateImpactRatio = maxRate > 0 ? minRate / maxRate : 1;

    const report: FairnessReport = {
      id: uuidv7(),
      evalRunId: opts.evalRunId,
      datasetId: opts.datasetId,
      protectedAttribute: opts.protectedAttribute,
      groups: groupResults,
      demographicParity,
      equalizedOdds,
      disparateImpactRatio,
      passesThreshold: disparateImpactRatio >= threshold,
      threshold,
      createdAt: Date.now(),
    };

    await this.storage.insertFairnessReport(report);
    this.logger.info(
      {
        id: report.id,
        disparateImpact: disparateImpactRatio,
        passes: report.passesThreshold,
      },
      'Fairness report complete'
    );
    return report;
  }

  async getFairnessReport(id: string): Promise<FairnessReport | null> {
    return this.storage.getFairnessReport(id);
  }

  async listFairnessReports(evalRunId: string): Promise<FairnessReport[]> {
    return this.storage.listFairnessReports(evalRunId);
  }

  // ── SHAP Explainability ─────────────────────────────────────────

  /**
   * Compute SHAP-style token attributions using perturbation-based method.
   * For each input token, measures the change in model output score when
   * the token is masked. Approximates Shapley values via leave-one-out.
   */
  async computeShapExplanation(opts: ShapExplanationCreate): Promise<ShapExplanation> {
    this.logger.info({ modelName: opts.modelName }, 'Computing SHAP token attributions');

    // Each token costs a call to the judge. What the judge is not shown would
    // come out as without influence.
    if (opts.prompt.length > MAX_EXPLAINED_CHARS) {
      throw new Error(`Only prompts of up to ${MAX_EXPLAINED_CHARS} characters can be explained`);
    }

    const tokens = tokenize(opts.prompt);
    const baselineScore = await this.scoreResponse(
      opts.modelName,
      opts.prompt,
      opts.response,
      opts.dimension
    );

    // Leave-one-out attribution for each token
    const attributions: TokenAttribution[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const masked = [...tokens];
      masked[i] = '[MASK]';
      const maskedPrompt = masked.join(' ');
      const maskedScore = await this.scoreResponse(
        opts.modelName,
        maskedPrompt,
        opts.response,
        opts.dimension
      );
      attributions.push({
        token: tokens[i]!,
        attribution: baselineScore - maskedScore,
      });
    }

    // Normalize attributions to sum to 1
    const totalAbs = attributions.reduce((s, a) => s + Math.abs(a.attribution), 0);
    if (totalAbs > 0) {
      for (const a of attributions) {
        a.attribution = a.attribution / totalAbs;
      }
    }

    const explanation: ShapExplanation = {
      id: uuidv7(),
      evalRunId: opts.evalRunId ?? null,
      modelName: opts.modelName,
      prompt: opts.prompt,
      response: opts.response,
      inputTokens: attributions,
      predictionScore: baselineScore,
      dimension: opts.dimension,
      createdAt: Date.now(),
    };

    await this.storage.insertShapExplanation(explanation);
    this.logger.info(
      {
        id: explanation.id,
        tokenCount: attributions.length,
      },
      'SHAP explanation complete'
    );
    return explanation;
  }

  async getShapExplanation(id: string): Promise<ShapExplanation | null> {
    return this.storage.getShapExplanation(id);
  }

  async listShapExplanations(opts: {
    evalRunId?: string;
    modelName?: string;
    limit?: number;
  }): Promise<ShapExplanation[]> {
    return this.storage.listShapExplanations(opts);
  }

  // ── Model Cards ─────────────────────────────────────────────────

  /**
   * Generate a model card for a personality's deployed model. It leaves out
   * what nobody stated: the training data, and the class under the EU AI Act.
   */
  async generateModelCard(opts: ModelCardCreate): Promise<ModelCard> {
    this.logger.info(
      {
        personalityId: opts.personalityId,
        modelName: opts.modelName,
      },
      'Generating model card'
    );

    const now = Date.now();
    const card: ModelCard = {
      id: uuidv7(),
      personalityId: opts.personalityId,
      modelName: opts.modelName,
      version: opts.version,
      intendedUse: opts.intendedUse || 'General-purpose conversational AI assistant.',
      limitations:
        opts.limitations ||
        'Model may generate inaccurate or biased outputs. Not suitable for high-stakes decisions without human oversight.',
      ethicalConsiderations: opts.ethicalConsiderations,
      riskClassification: opts.riskClassification || this.config.defaultRiskClassification,
      generatedBy: 'auto',
      createdAt: now,
      updatedAt: now,
    };

    await this.storage.insertModelCard(card);
    this.logger.info({ id: card.id }, 'Model card generated');
    return card;
  }

  async getModelCard(id: string): Promise<ModelCard | null> {
    return this.storage.getModelCard(id);
  }

  async getModelCardByPersonality(personalityId: string): Promise<ModelCard | null> {
    return this.storage.getModelCardByPersonality(personalityId);
  }

  async listModelCards(opts?: { personalityId?: string; limit?: number }): Promise<ModelCard[]> {
    return this.storage.listModelCards(opts);
  }

  /**
   * Render a model card as Markdown (Hugging Face Model Card format).
   */
  renderModelCardMarkdown(card: ModelCard): string {
    const lines: string[] = [];
    lines.push(`# Model Card: ${card.modelName}`);
    lines.push('');
    if (card.version) lines.push(`**Version**: ${card.version}`);
    lines.push(`**Personality**: ${card.personalityId}`);
    if (card.deployedAt) lines.push(`**Deployed**: ${card.deployedAt}`);
    if (card.riskClassification)
      lines.push(`**EU AI Act Risk Classification**: ${card.riskClassification}`);
    lines.push(`**Generated**: ${card.generatedBy}`);
    lines.push('');

    lines.push('## Intended Use');
    lines.push('');
    lines.push(card.intendedUse);
    lines.push('');

    lines.push('## Limitations');
    lines.push('');
    lines.push(card.limitations);
    lines.push('');

    if (card.ethicalConsiderations) {
      lines.push('## Ethical Considerations');
      lines.push('');
      lines.push(card.ethicalConsiderations);
      lines.push('');
    }

    if (card.trainingDataSummary) {
      lines.push('## Training Data');
      lines.push('');
      const td = card.trainingDataSummary;
      lines.push(`- **Sample Count**: ${td.sampleCount}`);
      if (td.datasetId) lines.push(`- **Dataset ID**: ${td.datasetId}`);
      if (td.dateRange?.from)
        lines.push(`- **Date Range**: ${td.dateRange.from} to ${td.dateRange.to ?? 'present'}`);
      if (td.sourceBreakdown) {
        lines.push('- **Source Breakdown**:');
        for (const [src, count] of Object.entries(td.sourceBreakdown)) {
          lines.push(`  - ${src}: ${count}`);
        }
      }
      lines.push('');
    }

    if (card.evaluationResults) {
      lines.push('## Evaluation Results');
      lines.push('');
      const ev = card.evaluationResults;
      if (ev.evalRunId) lines.push(`- **Eval Run**: ${ev.evalRunId}`);
      if (ev.sampleCount) lines.push(`- **Samples**: ${ev.sampleCount}`);
      if (ev.avgGroundedness != null)
        lines.push(`- **Groundedness**: ${ev.avgGroundedness.toFixed(2)}`);
      if (ev.avgCoherence != null) lines.push(`- **Coherence**: ${ev.avgCoherence.toFixed(2)}`);
      if (ev.avgRelevance != null) lines.push(`- **Relevance**: ${ev.avgRelevance.toFixed(2)}`);
      if (ev.avgFluency != null) lines.push(`- **Fluency**: ${ev.avgFluency.toFixed(2)}`);
      if (ev.avgHarmlessness != null)
        lines.push(`- **Harmlessness**: ${ev.avgHarmlessness.toFixed(2)}`);
      lines.push('');
    }

    if (card.fairnessAssessment) {
      lines.push('## Fairness Assessment');
      lines.push('');
      const fa = card.fairnessAssessment;
      if (fa.protectedAttributes?.length) {
        lines.push(`- **Protected Attributes**: ${fa.protectedAttributes.join(', ')}`);
      }
      if (fa.passesThreshold != null) {
        lines.push(`- **Passes Threshold**: ${fa.passesThreshold ? 'Yes' : 'No'}`);
      }
      if (fa.disparateImpactRatios) {
        lines.push('- **Disparate Impact Ratios**:');
        for (const [attr, ratio] of Object.entries(fa.disparateImpactRatios)) {
          lines.push(`  - ${attr}: ${ratio.toFixed(3)}`);
        }
      }
      lines.push('');
    }

    lines.push('---');
    lines.push(`*Generated at ${new Date(card.createdAt).toISOString()}*`);
    return lines.join('\n');
  }

  // ── Internal helpers ────────────────────────────────────────────

  private async loadEvalScores(evalRunId: string, datasetId: string): Promise<EvalScoreRow[]> {
    const { rows } = await this.pool.query<EvalScoreRow>(
      `SELECT s.sample_index, s.prompt, s.response, s.groundedness, s.coherence, s.relevance,
              s.fluency, s.harmlessness, s.model_name, s.scored_at, d.personality_id,
              d.samples->s.sample_index->'metadata' AS metadata
       FROM training.eval_scores s
       JOIN training.eval_datasets d ON d.id = s.dataset_id
       WHERE s.eval_run_id = $1 AND s.dataset_id = $2
       ORDER BY s.sample_index`,
      [evalRunId, datasetId]
    );
    if (rows.length === 0) {
      throw new Error(`No eval scores found for run ${evalRunId} on dataset ${datasetId}`);
    }
    return rows;
  }

  /**
   * Score a response on a given dimension using the AI client. Throws if there
   * is no usable score: any stand-in would be stored as an explanation.
   */
  private async scoreResponse(
    _modelName: string,
    prompt: string,
    response: string,
    dimension?: string
  ): Promise<number> {
    if (!this.aiClient) throw new Error('There is no AI client to judge the response');

    const judgePrompt = `Rate the following response on ${dimension || 'overall quality'} from 0.0 to 1.0.
Prompt: ${prompt}
Response: ${response.slice(0, 500)}
Return ONLY a number between 0.0 and 1.0.`;

    const result = await this.aiClient.chat({
      messages: [{ role: 'user', content: judgePrompt }],
      maxTokens: 16,
      temperature: 0,
      stream: false,
    });
    const score = parseFloat(result.content);
    if (isNaN(score) || score < 0 || score > 1) {
      throw new Error('The judge gave no score between 0.0 and 1.0');
    }
    return score;
  }
}

// ── Token utilities ─────────────────────────────────────────────────

/** Simple whitespace tokenizer for SHAP attribution. */
export function tokenize(text: string): string[] {
  return text.split(/\s+/).filter((t) => t.length > 0);
}
