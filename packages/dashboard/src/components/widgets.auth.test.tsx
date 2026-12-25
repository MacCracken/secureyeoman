// @vitest-environment jsdom
/** The widgets with requests of their own renew an expired token like every other component. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentType } from 'react';
import { fireEvent, screen } from '@testing-library/react';
import { clearAuthTokens, setAuthTokens } from '../api/client';
import { renderWithQuery } from '../test/render-with-query';
import AdvancedTrainingWidget from './AdvancedTrainingWidget';
import { AgentEvalWidget } from './AgentEvalWidget';
import AgnosticMetricsWidget from './AgnosticMetricsWidget';
import BatchInferenceWidget from './BatchInferenceWidget';
import CacheStatsCard from './CacheStatsCard';
import ContinualLearningWidget from './ContinualLearningWidget';
import { CostOptimizerWidget } from './CostOptimizerWidget';
import { DlpWidget } from './DlpWidget';
import HyperparamSearchWidget from './HyperparamSearchWidget';
import ResponsibleAiPage from './ResponsibleAiPage';
import { TeeStatusWidget } from './TeeStatusWidget';

const EXPIRED = 'expired-token';
const RENEWED = 'renewed-token';

/** A server for which the stored token has expired. Records what was asked with the new one. */
function serverWithExpiredToken() {
  const authorized: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/auth/refresh')) {
        return Response.json({ accessToken: RENEWED, refreshToken: 'refresh-2' });
      }
      const { Authorization } = init.headers as Record<string, string>;
      if (Authorization !== `Bearer ${RENEWED}`) {
        return Response.json({ error: 'Token expired' }, { status: 401 });
      }
      authorized.push(url);
      return Response.json({ error: 'Database not available' }, { status: 503 });
    })
  );
  return authorized;
}

describe('An expired token', () => {
  beforeEach(() => {
    setAuthTokens(EXPIRED, 'refresh-1');
  });
  afterEach(() => {
    clearAuthTokens();
    vi.unstubAllGlobals();
  });

  it.each<[string, ComponentType, string]>([
    ['AdvancedTrainingWidget', AdvancedTrainingWidget, '/api/v1/training/advanced/jobs'],
    ['AgentEvalWidget', AgentEvalWidget, '/api/v1/eval/suites'],
    ['AgnosticMetricsWidget', AgnosticMetricsWidget, '/api/v1/integrations/agnostic/widget'],
    ['BatchInferenceWidget', BatchInferenceWidget, '/api/v1/inference/batch/jobs'],
    ['CacheStatsCard', CacheStatsCard, '/api/v1/inference/cache/stats'],
    [
      'ContinualLearningWidget',
      ContinualLearningWidget,
      '/api/v1/training/continual/dataset-refresh',
    ],
    ['CostOptimizerWidget', CostOptimizerWidget, '/api/v1/model/cost-analysis?days=7'],
    ['DlpWidget', DlpWidget, '/api/v1/security/dlp/policies'],
    ['HyperparamSearchWidget', HyperparamSearchWidget, '/api/v1/training/hyperparam/searches'],
    ['TeeStatusWidget', TeeStatusWidget, '/api/v1/security/tee/providers'],
  ])('is renewed by %s', async (_, Widget, path) => {
    const authorized = serverWithExpiredToken();
    renderWithQuery(<Widget />);
    await vi.waitFor(() => {
      expect(authorized).toContain(path);
    });
  });

  it('is renewed by ResponsibleAiPage', async () => {
    const authorized = serverWithExpiredToken();
    renderWithQuery(<ResponsibleAiPage />);
    fireEvent.change(screen.getByPlaceholderText('Explanation ID'), { target: { value: 'e1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Explain' }));
    await vi.waitFor(() => {
      expect(authorized).toEqual(['/api/v1/responsible-ai/shap/e1']);
    });
  });
});
