// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockServer, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';
import { WorkflowsPage } from './WorkflowsPage';

/** A row as GET /workflows answers it. */
const WORKFLOW = {
  id: '0190c2f0-0000-7000-8000-000000000001',
  name: 'Nightly report',
  description: '',
  steps: [],
  edges: [],
  triggers: [],
  isEnabled: true,
  version: 1,
  createdBy: 'user',
  createdAt: 1,
  updatedAt: 1,
};

let server: ReturnType<typeof mockServer>;

beforeEach(() => {
  server = mockServer({ 'GET /workflows': { definitions: [WORKFLOW], total: 1 } });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('shows a failed load instead of "no workflows"', async () => {
  server.routes['GET /workflows'] = reply(503, { error: 'Database not available' });
  renderWithQuery(<WorkflowsPage />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Database not available');
  expect(screen.queryByText(/No workflows yet/)).not.toBeInTheDocument();
  expect(screen.queryByText('0')).not.toBeInTheDocument();
});

it('says why a workflow was not deleted', async () => {
  server.routes[`DELETE /workflows/${WORKFLOW.id}`] = reply(404, { error: 'Workflow not found' });
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  renderWithQuery(<WorkflowsPage />);
  await userEvent.click(await screen.findByTitle('Delete workflow'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Workflow not found');
  expect(screen.getByText('Nightly report')).toBeInTheDocument();
});
