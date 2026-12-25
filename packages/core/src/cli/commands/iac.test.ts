import Fastify from 'fastify';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { gatewayError, runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import type { IacManager } from '../../iac/iac-manager.js';
import { registerIacRoutes } from '../../iac/iac-routes.js';
import { iacCommand } from './iac.js';

const template = {
  id: 'terraform/vpc',
  name: 'VPC Setup',
  tool: 'terraform',
  cloudProvider: 'aws',
  category: 'networking',
  version: '1.2.0',
  files: [{ path: 'main.tf', content: '', sha256: 'x' }],
  valid: true,
  validationErrors: [] as string[],
};
const broken = {
  ...template,
  id: 'helm/web',
  name: 'Web',
  tool: 'helm',
  valid: false,
  validationErrors: ['Chart.yaml is missing'],
};
const manager = {
  listTemplates: vi.fn(async () => ({ items: [template, broken], total: 240 })),
  getTemplate: vi.fn(async (id: string) => [template, broken].find((t) => t.id === id) ?? null),
  syncFromGit: vi.fn(async () => ({ templates: [template], errors: [] as string[] })),
  validateTemplate: vi.fn(async (id: string) => ({
    valid: id === template.id,
    errors: id === template.id ? [] : ['Chart.yaml is missing'],
    warnings: ['No tags'],
    tool: 'terraform',
    fileCount: 1,
    durationMs: 2,
  })),
  listDeployments: vi.fn(async () => [
    {
      id: 'iac-deploy-1',
      templateId: template.id,
      templateName: 'VPC Setup',
      status: 'applied',
      deployedAt: Date.UTC(2026, 0, 2),
    },
  ]),
  getRepoInfo: vi.fn(async () => ({
    commitSha: 'abcdef0123',
    branch: 'main',
    shortSha: 'abcdef01',
  })),
};

let server: Answer;
beforeEach(async () => {
  vi.clearAllMocks();
  const app = Fastify();
  registerIacRoutes(app, { iacManager: manager as unknown as IacManager });
  await app.ready();
  server = servedBy(app);
});

const iac = (...argv: string[]) => runCommand(iacCommand, argv, server);

/** One call of every subcommand. */
const CALLS = [
  ['templates'],
  ['show', template.id],
  ['sync'],
  ['validate', template.id],
  ['deployments'],
  ['repo'],
];

describe('iac', () => {
  it.each(['-h', '--help'])('shows help with %s', async (flag) => {
    const { code, out } = await iac(flag);
    expect(code).toBe(0);
    expect(out).toContain('validate <templateId>');
  });

  it.each([[[]], [['unknown']]])('refuses the subcommand of %j', async (argv: string[]) => {
    const { code, err } = await iac(...argv);
    expect(code).toBe(1);
    expect(err).toContain('Unknown subcommand');
  });

  it.each(CALLS)('sends the token and prints the answer as JSON: %s', async (...argv) => {
    const { code, out, requests } = await iac(...argv, '--token', 'jwt', '--json');
    expect(code).toBe(0);
    expect(requests[0]!.headers.Authorization).toBe('Bearer jwt');
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it.each(CALLS)('prints why the server refused: %s', async (...argv) => {
    const { code, err } = await runCommand(iacCommand, argv, () =>
      gatewayError(500, 'Internal Server Error', 'Git pull failed: no remote')
    );
    expect(code).toBe(1);
    expect(err).toContain('Git pull failed: no remote (HTTP 500)');
  });

  it('lists the templates, and says that there are more', async () => {
    const { out } = await iac('templates');
    expect(out).toContain('IaC Templates (2 of 240)');
    expect(out).toContain('terraform/vpc  VPC Setup  [terraform, aws]');
    expect(out).toMatch(/helm\/web .*invalid/);
    expect(manager.listTemplates).toHaveBeenCalledWith(expect.objectContaining({ limit: 200 }));
  });

  it('says that there are no templates and no deployments', async () => {
    manager.listTemplates.mockResolvedValueOnce({ items: [], total: 0 });
    manager.listDeployments.mockResolvedValueOnce([]);
    expect((await iac('templates')).out).toContain('No templates found');
    expect((await iac('deployments')).out).toContain('No deployments found');
  });

  it('shows a template and what is wrong with it', async () => {
    const shown = await iac('show', template.id);
    expect(shown.code).toBe(0);
    expect(shown.out).toMatch(/Tool: +terraform/);
    expect(shown.out).toMatch(/Cloud: +aws/);
    expect(shown.out).toMatch(/Valid: +yes/);
    expect((await iac('show', broken.id)).out).toContain('Chart.yaml is missing');
  });

  it('counts what a sync brought', async () => {
    const { code, out } = await iac('sync');
    expect(code).toBe(0);
    expect(out).toMatch(/Templates synced: 1\n/);
  });

  it.each([[[]], [['--json']]])('fails when a sync found errors %j', async (flags: string[]) => {
    manager.syncFromGit.mockResolvedValueOnce({
      templates: [template, broken],
      errors: ['helm/web: Chart.yaml is missing'],
    });
    const { code, out } = await iac('sync', ...flags);
    expect(code).toBe(1);
    expect(out).toContain('helm/web: Chart.yaml is missing');
  });

  it('says that sync needs a license', async () => {
    const { code, err } = await runCommand(iacCommand, ['sync'], () =>
      Response.json({ error: 'x', feature: 'compliance_governance' }, { status: 402 })
    );
    expect(code).toBe(1);
    expect(err).toContain('requires an Enterprise license (feature: compliance_governance)');
  });

  it('validates a template', async () => {
    const { code, out } = await iac('validate', template.id);
    expect(code).toBe(0);
    expect(out).toMatch(/Valid: +yes/);
    expect(out).toContain('No tags');
  });

  it.each([[[]], [['--json']]])(
    'fails when the template is invalid %j',
    async (flags: string[]) => {
      const { code, out } = await iac('validate', broken.id, ...flags);
      expect(code).toBe(1);
      expect(out).toContain('Chart.yaml is missing');
    }
  );

  it('lists the deployments with their time', async () => {
    const { out } = await iac('deployments');
    expect(out).toContain('iac-deploy-1  VPC Setup  applied  2026-01-02 00:00:00');
  });

  it('shows branch and commit of the repository', async () => {
    const { out } = await iac('repo');
    expect(out).toMatch(/Branch: +main/);
    expect(out).toMatch(/Commit: +abcdef0123/);
  });

  it.each(['show', 'validate'])('asks for the template of %s', async (sub) => {
    const { code, err, requests } = await iac(sub);
    expect(code).toBe(1);
    expect(err).toContain(`Usage: secureyeoman iac ${sub}`);
    expect(requests).toEqual([]);
  });

  it('reports a server that is not there', async () => {
    const { code, err } = await runCommand(iacCommand, ['templates'], () => {
      throw new Error('Network error');
    });
    expect(code).toBe(1);
    expect(err).toContain('Network error');
  });
});
