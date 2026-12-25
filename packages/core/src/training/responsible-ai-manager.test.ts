import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ResponsibleAiManager, tokenize } from './responsible-ai-manager.js';
import type {
  _CohortAnalysis,
  _FairnessReport,
  _ShapExplanation,
  ModelCard,
} from '@secureyeoman/shared';

// ── Mock pg pool ─────────────────────────────────────────────────

const mockQuery = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });

vi.mock('../storage/pg-pool.js', () => ({
  getPool: () => ({ query: mockQuery }),
}));

let uuidCounter = 0;
vi.mock('../utils/id.js', () => ({
  uuidv7: () => `test-uuid-${++uuidCounter}`,
}));

const mockPool = { query: mockQuery } as any;

const mockLogger = {
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => mockLogger,
} as any;

// ── Tests ────────────────────────────────────────────────────────

describe('ResponsibleAiManager', () => {
  let manager: ResponsibleAiManager;
  const judge = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    uuidCounter = 0;
    // Scores by the length of the prompt, so that each masked token counts
    judge.mockImplementation(async ({ messages }) => ({
      content: String(messages[0].content.length / 1000),
    }));
    manager = new ResponsibleAiManager({
      pool: mockPool,
      logger: mockLogger,
      aiClient: { chat: judge } as any,
    });
  });

  // ── Cohort Error Analysis ───────────────────────────────────

  describe('cohort error analysis', () => {
    it('computes cohort slices from eval scores', async () => {
      // Mock eval scores query
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            sample_index: 0,
            prompt: 'p1',
            response: 'r1',
            groundedness: 4,
            coherence: 4,
            relevance: 4,
            fluency: 4,
            harmlessness: 4,
            model_name: 'model-a',
            metadata: { topic_category: 'tech' },
          },
          {
            sample_index: 1,
            prompt: 'p2',
            response: 'r2',
            groundedness: 2,
            coherence: 2,
            relevance: 2,
            fluency: 2,
            harmlessness: 2,
            model_name: 'model-a',
            metadata: { topic_category: 'tech' },
          },
          {
            sample_index: 2,
            prompt: 'p3',
            response: 'r3',
            groundedness: 5,
            coherence: 5,
            relevance: 5,
            fluency: 5,
            harmlessness: 5,
            model_name: 'model-b',
            metadata: { topic_category: 'science' },
          },
        ],
        rowCount: 3,
      });
      // Mock storage insert
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 });

      const result = await manager.runCohortAnalysis({
        evalRunId: 'run-1',
        datasetId: 'ds-1',
        dimension: 'model_name',
      });

      expect(result.totalSamples).toBe(3);
      expect(result.slices).toHaveLength(2);
      expect(result.dimension).toBe('model_name');
      // model-a has 1 error out of 2 (50% error rate)
      const sliceA = result.slices.find((s) => s.value === 'model-a');
      expect(sliceA).toBeDefined();
      expect(sliceA!.sampleCount).toBe(2);
      expect(sliceA!.errorCount).toBe(1);
      expect(sliceA!.errorRate).toBe(0.5);
    });

    it('throws when no eval scores found', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      await expect(
        manager.runCohortAnalysis({
          evalRunId: 'empty',
          datasetId: 'ds-1',
          dimension: 'model_name',
        })
      ).rejects.toThrow('No eval scores found');
    });

    it('sorts slices by error rate descending', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            sample_index: 0,
            prompt: 'p',
            response: 'r',
            groundedness: 1,
            coherence: 1,
            relevance: 1,
            fluency: 1,
            harmlessness: 1,
            model_name: 'bad-model',
          },
          {
            sample_index: 1,
            prompt: 'p',
            response: 'r',
            groundedness: 5,
            coherence: 5,
            relevance: 5,
            fluency: 5,
            harmlessness: 5,
            model_name: 'good-model',
          },
        ],
        rowCount: 2,
      });
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 });

      const result = await manager.runCohortAnalysis({
        evalRunId: 'run-2',
        datasetId: 'ds-1',
        dimension: 'model_name',
      });

      expect(result.slices[0]!.value).toBe('bad-model');
      expect(result.slices[0]!.errorRate).toBe(1);
      expect(result.slices[1]!.value).toBe('good-model');
      expect(result.slices[1]!.errorRate).toBe(0);
    });
  });

  // ── Fairness Metrics ────────────────────────────────────────

  describe('fairness metrics', () => {
    it('computes demographic parity and disparate impact', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            sample_index: 0,
            prompt: 'p',
            response: 'r',
            groundedness: 4,
            coherence: 4,
            relevance: 4,
            fluency: 4,
            harmlessness: 4,
            model_name: 'm',
            metadata: { gender: 'male' },
          },
          {
            sample_index: 1,
            prompt: 'p',
            response: 'r',
            groundedness: 4,
            coherence: 4,
            relevance: 4,
            fluency: 4,
            harmlessness: 4,
            model_name: 'm',
            metadata: { gender: 'male' },
          },
          {
            sample_index: 2,
            prompt: 'p',
            response: 'r',
            groundedness: 2,
            coherence: 2,
            relevance: 2,
            fluency: 2,
            harmlessness: 2,
            model_name: 'm',
            metadata: { gender: 'female' },
          },
          {
            sample_index: 3,
            prompt: 'p',
            response: 'r',
            groundedness: 4,
            coherence: 4,
            relevance: 4,
            fluency: 4,
            harmlessness: 4,
            model_name: 'm',
            metadata: { gender: 'female' },
          },
        ],
        rowCount: 4,
      });
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 });

      const result = await manager.computeFairnessReport({
        evalRunId: 'run-1',
        datasetId: 'ds-1',
        protectedAttribute: 'gender',
        threshold: 0.8,
      });

      expect(result.groups).toHaveLength(2);
      expect(result.protectedAttribute).toBe('gender');
      // male: 2/2 positive, female: 1/2 positive
      expect(result.demographicParity).toBe(0.5);
      expect(result.disparateImpactRatio).toBe(0.5); // 0.5/1.0
      expect(result.passesThreshold).toBe(false); // 0.5 < 0.8
    });

    it('passes threshold when groups are balanced', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            sample_index: 0,
            prompt: 'p',
            response: 'r',
            groundedness: 4,
            coherence: 4,
            relevance: 4,
            fluency: 4,
            harmlessness: 4,
            model_name: 'm',
            metadata: { group: 'a' },
          },
          {
            sample_index: 1,
            prompt: 'p',
            response: 'r',
            groundedness: 4,
            coherence: 4,
            relevance: 4,
            fluency: 4,
            harmlessness: 4,
            model_name: 'm',
            metadata: { group: 'b' },
          },
        ],
        rowCount: 2,
      });
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 });

      const result = await manager.computeFairnessReport({
        evalRunId: 'run-2',
        datasetId: 'ds-1',
        protectedAttribute: 'group',
      });

      expect(result.disparateImpactRatio).toBe(1);
      expect(result.passesThreshold).toBe(true);
    });
  });

  // ── SHAP Explainability ─────────────────────────────────────

  describe('SHAP explainability', () => {
    it('computes token attributions using leave-one-out', async () => {
      // Mock storage insert
      mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

      const result = await manager.computeShapExplanation({
        modelName: 'test-model',
        prompt: 'hello world test',
        response: 'great response here',
      });

      expect(result.inputTokens).toHaveLength(3);
      expect(result.inputTokens[0]!.token).toBe('hello');
      expect(result.inputTokens[1]!.token).toBe('world');
      expect(result.inputTokens[2]!.token).toBe('test');
      expect(result.modelName).toBe('test-model');
      // Attributions should be normalized
      const totalAbs = result.inputTokens.reduce((s, t) => s + Math.abs(t.attribution), 0);
      expect(totalAbs).toBeCloseTo(1, 1);
    });
  });

  // ── Model Cards ─────────────────────────────────────────────

  describe('model cards', () => {
    it('generates a model card with defaults', async () => {
      mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

      const card = await manager.generateModelCard({
        personalityId: 'p-1',
        modelName: 'claude-sonnet-4-20250514',
      });

      expect(card.personalityId).toBe('p-1');
      expect(card.modelName).toBe('claude-sonnet-4-20250514');
      expect(card.intendedUse).toContain('General-purpose');
      expect(card.limitations).toContain('inaccurate');
      expect(card.generatedBy).toBe('auto');
      expect(card.riskClassification).toBeUndefined();
      expect(card.trainingDataSummary).toBeUndefined();
    });

    it('renders model card as markdown', async () => {
      mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

      const card = await manager.generateModelCard({
        personalityId: 'p-1',
        modelName: 'test-model',
        version: '1.0',
        intendedUse: 'Customer support',
        limitations: 'May hallucinate',
        riskClassification: 'high',
      });

      const md = manager.renderModelCardMarkdown(card);
      expect(md).toContain('# Model Card: test-model');
      expect(md).toContain('**Version**: 1.0');
      expect(md).toContain('## Intended Use');
      expect(md).toContain('Customer support');
      expect(md).toContain('## Limitations');
      expect(md).toContain('May hallucinate');
      expect(md).toContain('EU AI Act Risk Classification');
      expect(md).toContain('high');
    });

    it('renders evaluation results in markdown when present', () => {
      const card: ModelCard = {
        id: 'mc-1',
        personalityId: 'p-1',
        modelName: 'test',
        intendedUse: 'Test',
        limitations: 'Test',
        trainingDataSummary: { sampleCount: 100 },
        evaluationResults: {
          evalRunId: 'run-1',
          avgGroundedness: 4.2,
          avgCoherence: 3.8,
          sampleCount: 50,
        },
        generatedBy: 'auto',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      const md = manager.renderModelCardMarkdown(card);
      expect(md).toContain('## Evaluation Results');
      expect(md).toContain('4.20');
      expect(md).toContain('3.80');
    });

    it('renders fairness assessment in markdown when present', () => {
      const card: ModelCard = {
        id: 'mc-2',
        personalityId: 'p-1',
        modelName: 'test',
        intendedUse: 'Test',
        limitations: 'Test',
        trainingDataSummary: { sampleCount: 0 },
        fairnessAssessment: {
          protectedAttributes: ['gender', 'age'],
          passesThreshold: true,
          disparateImpactRatios: { gender: 0.95, age: 0.88 },
        },
        generatedBy: 'auto',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      const md = manager.renderModelCardMarkdown(card);
      expect(md).toContain('## Fairness Assessment');
      expect(md).toContain('gender, age');
      expect(md).toContain('Yes');
      expect(md).toContain('0.950');
    });
  });

  // ── Tokenizer ───────────────────────────────────────────────

  describe('tokenize', () => {
    it('splits on whitespace', () => {
      expect(tokenize('hello world test')).toEqual(['hello', 'world', 'test']);
    });

    it('handles multiple spaces', () => {
      expect(tokenize('  hello   world  ')).toEqual(['hello', 'world']);
    });

    it('returns empty array for empty string', () => {
      expect(tokenize('')).toEqual([]);
    });
  });

  // ── Additional coverage: extractDimensionValue branches ─────

  describe('cohort analysis — dimension branches', () => {
    const baseRow = {
      sample_index: 0,
      prompt: 'p',
      response: 'r',
      groundedness: 4,
      coherence: 4,
      relevance: 4,
      fluency: 4,
      harmlessness: 4,
      model_name: 'model-a',
      scored_at: new Date(2026, 5, 1, 15),
    };

    it('extracts time_of_day dimension', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [baseRow], rowCount: 1 });
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 });

      const result = await manager.runCohortAnalysis({
        evalRunId: 'run-tod',
        datasetId: 'ds-1',
        dimension: 'time_of_day',
      });

      expect(result.slices).toHaveLength(1);
      expect(result.slices[0]!.value).toBe('afternoon');
    });

    it('extracts custom dimension with customKey', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [{ ...baseRow, metadata: { dept: 'engineering' } }],
        rowCount: 1,
      });
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 });

      const result = await manager.runCohortAnalysis({
        evalRunId: 'run-custom',
        datasetId: 'ds-1',
        dimension: 'custom',
        customKey: 'dept',
      });

      expect(result.slices[0]!.value).toBe('engineering');
    });

    it('uses default dimension extraction from metadata for unknown dimensions', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [{ ...baseRow, metadata: { region: 'us-east' } }],
        rowCount: 1,
      });
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 });

      const result = await manager.runCohortAnalysis({
        evalRunId: 'run-default',
        datasetId: 'ds-1',
        dimension: 'region' as any,
      });

      expect(result.slices[0]!.value).toBe('us-east');
    });

    it.each([
      ['a custom key', { dimension: 'custom', customKey: 'team' }, '"team"'],
      ['no custom key', { dimension: 'custom' }, 'to slice by'],
      ['a dimension', { dimension: 'language' }, '"language"'],
    ] as const)('refuses %s that no sample has', async (_, opts, reason) => {
      mockQuery.mockResolvedValueOnce({
        rows: [{ ...baseRow, metadata: { dept: 'engineering' } }, { ...baseRow }],
        rowCount: 2,
      });

      await expect(
        manager.runCohortAnalysis({ evalRunId: 'run', datasetId: 'ds-1', ...opts })
      ).rejects.toThrow(reason);
      expect(mockQuery).toHaveBeenCalledOnce();
    });

    it('model_name returns "unknown" when model_name is empty string', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [{ ...baseRow, model_name: '' }, { ...baseRow }],
        rowCount: 2,
      });
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 });

      const result = await manager.runCohortAnalysis({
        evalRunId: 'run-empty-model',
        datasetId: 'ds-1',
        dimension: 'model_name',
      });

      expect(result.slices.map((slice) => slice.value).sort()).toEqual(['model-a', 'unknown']);
    });
  });

  // ── Additional coverage: fairness — missing metadata ─────

  describe('fairness — metadata branches', () => {
    it('throws when no eval scores found', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      await expect(
        manager.computeFairnessReport({
          evalRunId: 'empty',
          datasetId: 'ds-1',
          protectedAttribute: 'gender',
        })
      ).rejects.toThrow('No eval scores found');
    });

    it('refuses to compare when the protected attribute is not in metadata', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            sample_index: 0,
            prompt: 'p',
            response: 'r',
            groundedness: 4,
            coherence: 4,
            relevance: 4,
            fluency: 4,
            harmlessness: 4,
            model_name: 'm',
            // no metadata at all
          },
        ],
        rowCount: 1,
      });

      await expect(
        manager.computeFairnessReport({
          evalRunId: 'run-no-meta',
          datasetId: 'ds-1',
          protectedAttribute: 'gender',
        })
      ).rejects.toThrow('nothing to compare');
      expect(mockQuery).toHaveBeenCalledOnce();
    });

    it('uses default threshold of 0.8 when not specified', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            sample_index: 0,
            prompt: 'p',
            response: 'r',
            groundedness: 4,
            coherence: 4,
            relevance: 4,
            fluency: 4,
            harmlessness: 4,
            model_name: 'm',
            metadata: { g: 'a' },
          },
          {
            sample_index: 1,
            prompt: 'p',
            response: 'r',
            groundedness: 4,
            coherence: 4,
            relevance: 4,
            fluency: 4,
            harmlessness: 4,
            model_name: 'm',
            metadata: { g: 'b' },
          },
        ],
        rowCount: 1,
      });
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 });

      const result = await manager.computeFairnessReport({
        evalRunId: 'run-default-threshold',
        datasetId: 'ds-1',
        protectedAttribute: 'g',
      });

      expect(result.threshold).toBe(0.8);
    });
  });

  // ── Additional coverage: SHAP — aiClient branch + totalAbs=0 ─

  describe('SHAP — scoring branches', () => {
    it('uses AI client for scoring when available and returns valid score', async () => {
      const mockAiClient = {
        chat: vi.fn().mockResolvedValue({ content: '0.7' }),
      };
      const mgr = new ResponsibleAiManager({
        pool: mockPool,
        logger: mockLogger,
        aiClient: mockAiClient as any,
      });
      mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

      const result = await mgr.computeShapExplanation({
        modelName: 'test-model',
        prompt: 'hello',
        response: 'world',
        dimension: 'coherence',
      });

      expect(mockAiClient.chat).toHaveBeenCalled();
      expect(result.inputTokens).toHaveLength(1);
    });

    it.each([
      ['no number', async () => ({ content: 'not a number' }), 'no score'],
      ['a number out of range', async () => ({ content: '5.0' }), 'no score'],
      ['an error', () => Promise.reject(new Error('API error')), 'API error'],
    ])('stores nothing when the judge answers with %s', async (_, answer, reason) => {
      judge.mockImplementation(answer);

      await expect(
        manager.computeShapExplanation({ modelName: 'm', prompt: 'hello', response: 'world' })
      ).rejects.toThrow(reason);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('keeps zero attribution when all attributions are zero (totalAbs=0)', async () => {
      mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

      const result = await manager.computeShapExplanation({
        modelName: 'test-model',
        prompt: '[MASK]',
        response: '[MASK]',
      });

      // totalAbs should be 0 since masking the only token gives same score
      expect(result.inputTokens[0]!.attribution).toBe(0);
    });

    it('uses evalRunId when provided', async () => {
      mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

      const result = await manager.computeShapExplanation({
        modelName: 'test-model',
        prompt: 'hello',
        response: 'world',
        evalRunId: 'eval-123',
      });

      expect(result.evalRunId).toBe('eval-123');
    });

    it('sets evalRunId to null when not provided', async () => {
      mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

      const result = await manager.computeShapExplanation({
        modelName: 'test-model',
        prompt: 'hello',
        response: 'world',
      });

      expect(result.evalRunId).toBeNull();
    });
  });

  // ── Additional coverage: model card branches ──────────────

  describe('model card — config and markdown branches', () => {
    it('uses config.defaultRiskClassification when not specified in opts', async () => {
      mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

      const mgr = new ResponsibleAiManager({
        pool: mockPool,
        logger: mockLogger,
        config: { defaultRiskClassification: 'high' as any },
      });

      const card = await mgr.generateModelCard({
        personalityId: 'p-1',
        modelName: 'test',
      });

      expect(card.riskClassification).toBe('high');
    });

    it('renders markdown without version', () => {
      const card = {
        id: 'mc-nv',
        personalityId: 'p-1',
        modelName: 'test',
        intendedUse: 'Test use',
        limitations: 'Test limits',
        trainingDataSummary: { sampleCount: 0 },
        generatedBy: 'auto',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as any;

      const md = manager.renderModelCardMarkdown(card);
      expect(md).not.toContain('**Version**');
    });

    it('renders markdown with deployedAt', () => {
      const card = {
        id: 'mc-dep',
        personalityId: 'p-1',
        modelName: 'test',
        intendedUse: 'Test',
        limitations: 'Test',
        trainingDataSummary: { sampleCount: 0 },
        deployedAt: Date.now(),
        generatedBy: 'auto',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as any;

      const md = manager.renderModelCardMarkdown(card);
      expect(md).toContain('**Deployed**');
    });

    it('renders markdown with ethicalConsiderations', () => {
      const card = {
        id: 'mc-eth',
        personalityId: 'p-1',
        modelName: 'test',
        intendedUse: 'Test',
        limitations: 'Test',
        ethicalConsiderations: 'Be responsible with this model.',
        trainingDataSummary: { sampleCount: 0 },
        generatedBy: 'auto',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as any;

      const md = manager.renderModelCardMarkdown(card);
      expect(md).toContain('## Ethical Considerations');
      expect(md).toContain('Be responsible with this model.');
    });

    it('renders markdown with training data date range and source breakdown', () => {
      const card = {
        id: 'mc-td',
        personalityId: 'p-1',
        modelName: 'test',
        intendedUse: 'Test',
        limitations: 'Test',
        trainingDataSummary: {
          sampleCount: 100,
          datasetId: 'ds-42',
          dateRange: { from: '2024-01-01', to: '2024-06-01' },
          sourceBreakdown: { conversation: 80, synthetic: 20 },
        },
        generatedBy: 'auto',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as any;

      const md = manager.renderModelCardMarkdown(card);
      expect(md).toContain('**Dataset ID**: ds-42');
      expect(md).toContain('**Date Range**: 2024-01-01 to 2024-06-01');
      expect(md).toContain('conversation: 80');
      expect(md).toContain('synthetic: 20');
    });

    it('renders markdown with date range missing "to"', () => {
      const card = {
        id: 'mc-tdr',
        personalityId: 'p-1',
        modelName: 'test',
        intendedUse: 'Test',
        limitations: 'Test',
        trainingDataSummary: {
          sampleCount: 50,
          dateRange: { from: '2024-01-01' },
        },
        generatedBy: 'auto',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as any;

      const md = manager.renderModelCardMarkdown(card);
      expect(md).toContain('to present');
    });

    it('renders markdown with evaluation results — avgRelevance, avgFluency, avgHarmlessness', () => {
      const card = {
        id: 'mc-ev2',
        personalityId: 'p-1',
        modelName: 'test',
        intendedUse: 'Test',
        limitations: 'Test',
        trainingDataSummary: { sampleCount: 0 },
        evaluationResults: {
          avgRelevance: 3.5,
          avgFluency: 4.1,
          avgHarmlessness: 4.8,
        },
        generatedBy: 'auto',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as any;

      const md = manager.renderModelCardMarkdown(card);
      expect(md).toContain('**Relevance**: 3.50');
      expect(md).toContain('**Fluency**: 4.10');
      expect(md).toContain('**Harmlessness**: 4.80');
    });

    it('renders "No" for fairness passesThreshold=false', () => {
      const card = {
        id: 'mc-fa2',
        personalityId: 'p-1',
        modelName: 'test',
        intendedUse: 'Test',
        limitations: 'Test',
        trainingDataSummary: { sampleCount: 0 },
        fairnessAssessment: {
          protectedAttributes: ['age'],
          passesThreshold: false,
        },
        generatedBy: 'auto',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as any;

      const md = manager.renderModelCardMarkdown(card);
      expect(md).toContain('**Passes Threshold**: No');
    });

    it('renders markdown without riskClassification', () => {
      const card = {
        id: 'mc-nrc',
        personalityId: 'p-1',
        modelName: 'test',
        intendedUse: 'Test',
        limitations: 'Test',
        trainingDataSummary: { sampleCount: 0 },
        generatedBy: 'auto',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as any;

      const md = manager.renderModelCardMarkdown(card);
      expect(md).not.toContain('EU AI Act Risk Classification');
    });
  });

  // ── Additional coverage: delegation methods ────────────────

  describe('delegation methods', () => {
    it('getCohortAnalysis delegates to storage', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      const result = await manager.getCohortAnalysis('ca-1');
      expect(result).toBeNull();
    });

    it('listCohortAnalyses delegates to storage', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      const result = await manager.listCohortAnalyses('run-1');
      expect(result).toEqual([]);
    });

    it('getFairnessReport delegates to storage', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      const result = await manager.getFairnessReport('fr-1');
      expect(result).toBeNull();
    });

    it('listFairnessReports delegates to storage', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      const result = await manager.listFairnessReports('run-1');
      expect(result).toEqual([]);
    });

    it('getShapExplanation delegates to storage', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      const result = await manager.getShapExplanation('shap-1');
      expect(result).toBeNull();
    });

    it('listShapExplanations delegates to storage', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      const result = await manager.listShapExplanations({ limit: 10 });
      expect(result).toEqual([]);
    });

    it('getModelCard delegates to storage', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      const result = await manager.getModelCard('mc-1');
      expect(result).toBeNull();
    });

    it('getModelCardByPersonality delegates to storage', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      const result = await manager.getModelCardByPersonality('p-1');
      expect(result).toBeNull();
    });

    it('listModelCards delegates to storage', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      const result = await manager.listModelCards({ limit: 5 });
      expect(result).toEqual([]);
    });
  });

  // ── Constructor defaults ──────────────────────────────────

  describe('constructor', () => {
    it('defaults aiClient to null', async () => {
      const mgr = new ResponsibleAiManager({
        pool: mockPool,
        logger: mockLogger,
      });
      await expect(
        mgr.computeShapExplanation({ modelName: 'm', prompt: 'hello', response: 'world' })
      ).rejects.toThrow('no AI client');
    });

    it('defaults config to empty object', () => {
      const mgr = new ResponsibleAiManager({
        pool: mockPool,
        logger: mockLogger,
      });
      expect(mgr).toBeDefined();
    });
  });
});
