import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowManager } from '../../workflow/workflow-manager.js';
import { registerWorkflowRoutes } from '../../workflow/workflow-routes.js';
import { gatewayError, runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import { workflowCommand } from './workflow.js';

const definition = {
  id: 'wf-1',
  name: 'Deploy Pipeline',
  description: 'Ships it',
  steps: [{ id: 's1', config: { toolName: 'git_push' } }, { id: 's2' }],
  edges: [],
  triggers: [],
  isEnabled: true,
  createdAt: Date.UTC(2026, 0, 2),
};
const run = {
  id: 'run-1',
  workflowId: 'wf-1',
  status: 'failed',
  error: 'Step timed out',
  createdAt: Date.UTC(2026, 0, 3),
  startedAt: Date.UTC(2026, 0, 3, 1),
  completedAt: Date.UTC(2026, 0, 3, 2),
};
const manager = {
  listDefinitions: vi.fn(async () => ({
    definitions: [definition, { ...definition, id: 'wf-2', isEnabled: false }],
    total: 130,
  })),
  getDefinition: vi.fn(async (id: string) => (id === 'wf-1' ? definition : null)),
  createDefinition: vi.fn(async (data: object) => ({ ...definition, ...data, id: 'wf-new' })),
  triggerRun: vi.fn(async (id: string) => {
    if (id !== 'wf-1') throw new Error('Workflow is disabled');
    return { ...run, status: 'pending' };
  }),
  listRuns: vi.fn(async () => ({ runs: [run], total: 1 })),
  getRun: vi.fn(async (id: string) =>
    id === 'run-1'
      ? { ...run, stepRuns: [{ stepName: 'Build', status: 'failed', error: 'exit 2' }] }
      : null
  ),
  cancelRun: vi.fn(async (id: string) => (id === 'run-1' ? { ...run, status: 'cancelled' } : null)),
};

let server: Answer;
let dir: string;
beforeEach(async () => {
  vi.clearAllMocks();
  dir = mkdtempSync(join(tmpdir(), 'cli-workflow-'));
  const app = Fastify();
  registerWorkflowRoutes(app, { workflowManager: manager as unknown as WorkflowManager });
  await app.ready();
  server = servedBy(app);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const workflow = (...argv: string[]) => runCommand(workflowCommand, argv, server);

describe('workflow', () => {
  it.each(['--help', '-h'])('shows help with %s', async (flag) => {
    const { code, out } = await workflow(flag);
    expect(code).toBe(0);
    expect(out).toContain('Usage:');
    expect(out).toContain('export');
  });

  it.each([[], ['unknown']])('refuses an unknown subcommand: %s', async (...argv) => {
    const { code, err } = await workflow(...argv);
    expect(code).toBe(1);
    expect(err).toContain('Unknown subcommand');
  });

  it('lists workflows and says when there are more', async () => {
    const { code, out } = await workflow('list');
    expect(manager.listDefinitions).toHaveBeenCalledWith({ limit: 100, offset: 0 });
    expect(code).toBe(0);
    expect(out).toContain('Workflows (2 of 130)');
    expect(out).toContain('wf-1  Deploy Pipeline  enabled  2 steps');
    expect(out).toContain('wf-2  Deploy Pipeline  disabled  2 steps');
    manager.listDefinitions.mockResolvedValueOnce({ definitions: [], total: 0 });
    expect((await workflow('list')).out).toContain('No workflows found');
  });

  it('shows a workflow', async () => {
    const { code, out } = await workflow('show', 'wf-1');
    expect(code).toBe(0);
    expect(out).toContain('ID:          wf-1');
    expect(out).toContain('Name:        Deploy Pipeline');
    expect(out).toContain('Status:      enabled');
    expect(out).toContain('Steps:       2');
    expect(out).toContain('Ships it');
    expect(out).toContain('2026-01-02 00:00:00');
  });

  it('triggers a run', async () => {
    const { code, out } = await workflow('run', 'wf-1', '--input', '{"env":"prod"}');
    expect(manager.triggerRun).toHaveBeenCalledWith('wf-1', { env: 'prod' }, 'manual');
    expect(code).toBe(0);
    expect(out).toContain('Triggered run run-1');
    await workflow('run', 'wf-1');
    expect(manager.triggerRun).toHaveBeenLastCalledWith('wf-1', undefined, 'manual');
  });

  it('refuses input that is no JSON', async () => {
    const { code, err, requests } = await workflow('run', 'wf-1', '--input', '{bad');
    expect(code).toBe(1);
    expect(err).toContain('Invalid JSON for --input');
    expect(requests).toEqual([]);
  });

  it('lists the runs', async () => {
    const { code, out } = await workflow('runs', 'wf-1');
    expect(manager.listRuns).toHaveBeenCalledWith('wf-1', { limit: 100, offset: 0 });
    expect(code).toBe(0);
    expect(out).toContain('Workflow Runs (1)');
    expect(out).toContain('run-1  failed  2026-01-03 00:00:00');
    manager.listRuns.mockResolvedValueOnce({ runs: [], total: 0 });
    expect((await workflow('runs', 'wf-1')).out).toContain('No runs found');
  });

  it('shows a run with its end, error and steps', async () => {
    const { code, out } = await workflow('run-detail', 'run-1');
    expect(code).toBe(0);
    expect(out).toContain('Run ID:    run-1');
    expect(out).toContain('Started:   2026-01-03 01:00:00');
    expect(out).toContain('Finished:  2026-01-03 02:00:00');
    expect(out).toContain('Step timed out');
    expect(out).toContain('Build  failed  exit 2');
  });

  it('cancels a run, but not one that has ended', async () => {
    const { code, out } = await workflow('cancel', 'run-1');
    expect(code).toBe(0);
    expect(out).toContain('Cancelled run run-1');
    manager.cancelRun.mockResolvedValueOnce({ ...run, status: 'completed' });
    const ended = await workflow('cancel', 'run-1');
    expect(ended.code).toBe(1);
    expect(ended.err).toContain('Run run-1 is already completed');
  });

  it('imports what it has exported', async () => {
    const path = join(dir, 'wf.json');
    const exported = await workflow('export', 'wf-1', '--out', path);
    expect(exported.code).toBe(0);
    expect(exported.out).toContain(`Exported to ${path}`);
    expect(JSON.parse(readFileSync(path, 'utf-8')).workflow).toEqual(definition);
    expect(JSON.parse((await workflow('export', 'wf-1')).out).workflow).toEqual(definition);

    const { code, out } = await workflow('import', path);
    expect(manager.createDefinition).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Deploy Pipeline', steps: definition.steps }),
      undefined // Nobody is signed in here, whose rights a schedule could have
    );
    expect(code).toBe(0);
    expect(out).toContain('Imported workflow Deploy Pipeline (wf-new)');
    expect(out).toContain('Needs tools: git_push');
  });

  it('refuses an import file that is missing or no JSON', async () => {
    expect((await workflow('import', join(dir, 'none.json'))).err).toContain('Failed to read file');
    const path = join(dir, 'bad.json');
    writeFileSync(path, 'nope');
    const { code, err } = await workflow('import', path);
    expect(code).toBe(1);
    expect(err).toContain('valid JSON');
  });

  it.each([
    ['show', 'a/b', 'Workflow not found (HTTP 404)'],
    ['run', 'a/b', 'Workflow is disabled (HTTP 400)'],
    ['run-detail', 'a/b', 'Run not found (HTTP 404)'],
    ['cancel', 'a/b', 'Run not found (HTTP 404)'],
    ['export', 'a/b', 'Workflow not found (HTTP 404)'],
  ])('%s shows why the server refuses', async (sub, id, reason) => {
    const { code, err, requests } = await workflow(sub, id);
    expect(requests[0]!.path).toContain('a%2Fb');
    expect(code).toBe(1);
    expect(err).toContain(reason);
  });

  it.each(['show', 'run', 'runs', 'run-detail', 'cancel', 'export', 'import'])(
    '%s needs an argument',
    async (sub) => {
      const { code, err } = await workflow(sub);
      expect(code).toBe(1);
      expect(err).toContain(`Usage: secureyeoman workflow ${sub}`);
    }
  );

  it.each([
    ['list'],
    ['show', 'wf-1'],
    ['run', 'wf-1'],
    ['runs', 'wf-1'],
    ['run-detail', 'run-1'],
    ['cancel', 'run-1'],
    ['export', 'wf-1'],
  ])('prints JSON and sends the token: %s', async (...argv) => {
    const { code, out, requests } = await workflow(...argv, '--json', '--token', 'jwt');
    expect(code).toBe(0);
    expect(() => JSON.parse(out)).not.toThrow();
    expect(requests[0]!.headers.Authorization).toBe('Bearer jwt');
  });

  it('shows why a list is refused, and network errors', async () => {
    for (const argv of [['list'], ['runs', 'wf-1']]) {
      const { code, err } = await runCommand(workflowCommand, argv, () =>
        gatewayError(403, 'Forbidden', 'No access')
      );
      expect(code).toBe(1);
      expect(err).toContain('No access (HTTP 403)');
    }
    const failed = await runCommand(workflowCommand, ['list'], () => {
      throw new Error('Network error');
    });
    expect(failed.code).toBe(1);
    expect(failed.err).toContain('Network error');
  });
});
