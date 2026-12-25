// @vitest-environment jsdom
/** What the training tabs say when crates/sy-core/src/routes/training.rs refuses. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockServer, notImplemented, reply } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';
import { DeploymentTab } from './DeploymentTab';
import { DistillationTab } from './DistillationTab';
import { EvaluationTab } from './EvaluationTab';
import { FinetuneTab } from './FinetuneTab';

const NO_RUNNER =
  'This server has no training runner: the jobs an earlier server recorded can be read and deleted, but no job can be created, run, resumed or registered';
const NO_JUDGE =
  'This server has no model judge: evaluations and comparisons cannot be run, only read';
const NO_AB =
  'This server does not split conversations between two models, so an A/B test would never gather results';
const down = reply(503, { error: 'Database not available' });

const job = {
  id: 'd1',
  name: 'Old job',
  teacherProvider: 'anthropic',
  teacherModel: 'opus',
  exportFormat: 'sharegpt',
  maxSamples: 10,
  personalityIds: [],
  outputPath: 'old.jsonl',
  status: 'pending',
  samplesGenerated: 0,
  errorMessage: null,
  createdAt: 1,
  completedAt: null,
};
const dataset = { id: 'e1', name: 'Greetings', sampleCount: 2, createdAt: 1 };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the training tabs', () => {
  it('say why a distillation job was not run or deleted', async () => {
    mockServer({
      'GET /training/distillation/jobs': { jobs: [job] },
      'POST /training/distillation/jobs/d1/run': notImplemented(NO_RUNNER),
      'DELETE /training/distillation/jobs/d1': reply(404, { error: 'Job not found' }),
    });
    const user = userEvent.setup();
    renderWithQuery(<DistillationTab />);
    await user.click(await screen.findByTitle('Run job'));
    expect(await screen.findByText(`Could not run the job: ${NO_RUNNER}`)).toBeInTheDocument();
    await user.click(screen.getByTitle('Delete job'));
    expect(await screen.findByText('Could not delete the job: Job not found')).toBeInTheDocument();
  });

  it.each([
    ['distillation', <DistillationTab key="d" />],
    ['finetune', <FinetuneTab key="f" />],
  ])('say why the %s jobs could not be loaded', async (kind, tab) => {
    mockServer({ [`GET /training/${kind}/jobs`]: down });
    renderWithQuery(tab);
    expect(
      await screen.findByText('Could not load jobs: Database not available')
    ).toBeInTheDocument();
  });

  it('say why models were not compared, and that the samples are no list', async () => {
    const { to } = mockServer({
      'GET /training/judge/datasets': { datasets: [dataset] },
      'GET /training/judge/runs': { runs: [] },
      'GET /training/judge/comparisons': { comparisons: [] },
      'POST /training/judge/pairwise': notImplemented(NO_JUDGE),
    });
    const user = userEvent.setup();
    renderWithQuery(<EvaluationTab />);
    await screen.findByText('Greetings');
    await user.selectOptions(screen.getAllByLabelText('Dataset')[1], 'e1');
    await user.type(screen.getByLabelText('Model A'), 'a');
    await user.type(screen.getByLabelText('Model B'), 'b');
    await user.click(screen.getByRole('button', { name: 'Compare' }));
    expect(
      await screen.findByText(`Could not run the comparison: ${NO_JUDGE}`)
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /New Dataset/ }));
    await user.type(screen.getByPlaceholderText('Dataset name'), 'Mine');
    await user.type(screen.getByPlaceholderText(/Samples JSON/), 'no json');
    await user.click(screen.getByRole('button', { name: 'Create' }));
    expect(screen.getByText(/The samples must be a JSON list/)).toBeInTheDocument();
    expect(to('POST /training/judge/datasets')).toHaveLength(0);
  });

  it('do not show failed lists of evaluations as empty', async () => {
    mockServer({
      'GET /training/judge/datasets': down,
      'GET /training/judge/runs': down,
      'GET /training/judge/comparisons': down,
    });
    renderWithQuery(<EvaluationTab />);
    for (const what of ['datasets', 'evaluation runs', 'comparisons']) {
      expect(
        await screen.findByText(`Could not load the ${what}: Database not available`)
      ).toBeInTheDocument();
    }
  });

  it('say why an A/B test was not created, and keep what was typed', async () => {
    mockServer({
      'GET /training/ab-tests': { tests: [] },
      'POST /training/ab-tests': notImplemented(NO_AB),
      'POST /training/deploy/rollback': reply(404, { error: 'No previous model to rollback to' }),
    });
    const user = userEvent.setup();
    renderWithQuery(<DeploymentTab />);
    await user.type(await screen.findByPlaceholderText('Name'), 'Try');
    await user.type(screen.getAllByPlaceholderText('Personality ID')[1], 'p1');
    await user.type(screen.getByPlaceholderText('Model A'), 'a');
    await user.type(screen.getByPlaceholderText('Model B'), 'b');
    await user.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText(`Could not create the A/B test: ${NO_AB}`)).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Name')).toHaveValue('Try');

    await user.type(screen.getAllByPlaceholderText('Personality ID')[0], 'p1');
    await user.click(screen.getByRole('button', { name: 'Rollback' }));
    expect(
      await screen.findByText('Could not roll back: No previous model to rollback to')
    ).toBeInTheDocument();
  });

  it('do not show failed A/B tests as none', async () => {
    mockServer({ 'GET /training/ab-tests': down });
    renderWithQuery(<DeploymentTab />);
    expect(
      await screen.findByText('Could not load the A/B tests: Database not available')
    ).toBeInTheDocument();
    expect(screen.queryByText('No A/B tests yet.')).not.toBeInTheDocument();
  });
});
