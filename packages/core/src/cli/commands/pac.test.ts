import Fastify from 'fastify';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { gatewayError, runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import type { BundleManager } from '../../policy-as-code/bundle-manager.js';
import { registerPolicyAsCodeRoutes } from '../../policy-as-code/policy-as-code-routes.js';
import { pacCommand } from './pac.js';

const bundle = {
  id: 'security-baseline@1.2.0/abc',
  metadata: { name: 'security-baseline', version: '1.2.0', enforcement: 'block' },
  files: [{ path: 'access/require-mfa.rego', language: 'rego', source: 'x', sha256: 'y' }],
  valid: true,
  validationErrors: [] as string[],
};
const broken = {
  ...bundle,
  id: 'broken@0.1.0',
  metadata: { name: 'broken', version: '0.1.0' },
  valid: false,
  validationErrors: ['a.rego: missing package declaration'],
};
const deployment = {
  id: 'deploy-1767312000000-0a1b2c3d',
  bundleId: bundle.id,
  bundleName: 'security-baseline',
  bundleVersion: '1.2.0',
  status: 'deployed',
  policyCount: 1,
  errorCount: 0,
  deployedAt: Date.UTC(2026, 0, 2),
};

const manager = {
  listBundles: vi.fn(async () => ({ items: [bundle, broken], total: 320 })),
  getBundle: vi.fn(async (id: string) => [bundle, broken].find((b) => b.id === id) ?? null),
  syncFromGit: vi.fn(async () => ({ bundles: [bundle], deployments: [deployment] })),
  compileAndDeploy: vi.fn(async (name: string) =>
    name === 'broken' ? { bundle: broken, deployment: null } : { bundle, deployment }
  ),
  listDeployments: vi.fn(async () => [deployment]),
  rollback: vi.fn(async () => deployment),
  evaluate: vi.fn(async ({ policyId }: { policyId: string }) => ({
    policyId,
    allowed: false,
    enforcement: 'warn',
    reason: 'Policy denies action',
    durationMs: 3,
    engine: 'opa',
    evaluatedAt: 1,
  })),
};

let server: Answer;
beforeEach(async () => {
  // Back to the answers above.
  vi.resetAllMocks();
  const app = Fastify();
  registerPolicyAsCodeRoutes(app, { bundleManager: manager as unknown as BundleManager });
  await app.ready();
  server = servedBy(app);
});

const pac = (...argv: string[]) => runCommand(pacCommand, argv, server);

/** One call of every subcommand. */
const CALLS = [
  ['bundles'],
  ['show', bundle.id],
  ['sync'],
  ['deploy', 'security-baseline'],
  ['deployments'],
  ['rollback', 'security-baseline', deployment.id],
  ['evaluate', 'security.mfa/allow'],
];

describe('pac', () => {
  it.each(['-h', '--help'])('shows help with %s', async (flag) => {
    const { code, out } = await pac(flag);
    expect(code).toBe(0);
    expect(out).toContain('rollback <bundleName> <deploymentId>');
  });

  it.each([[[]], [['unknown']]])('refuses the subcommand of %j', async (argv: string[]) => {
    const { code, err } = await pac(...argv);
    expect(code).toBe(1);
    expect(err).toContain('Unknown subcommand');
  });

  it.each(CALLS)('sends the token and prints the answer as JSON: %s', async (...argv) => {
    const { code, out, requests } = await pac(...argv, '--token', 'jwt', '--json');
    expect(code).toBe(0);
    expect(requests[0]!.headers.Authorization).toBe('Bearer jwt');
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it.each(CALLS)('prints why the server refused: %s', async (...argv) => {
    const { code, err } = await runCommand(pacCommand, argv, () =>
      gatewayError(500, 'Internal Server Error', 'Git pull failed: no remote')
    );
    expect(code).toBe(1);
    expect(err).toContain('Git pull failed: no remote (HTTP 500)');
  });

  it('lists the bundles, and says that there are more', async () => {
    const { out } = await pac('bundles');
    expect(out).toContain('Policy Bundles (2 of 320)');
    expect(out).toContain(`security-baseline  1.2.0  valid  ${bundle.id}`);
    expect(out).toContain('broken  0.1.0  invalid');
    expect(manager.listBundles).toHaveBeenCalledWith(expect.objectContaining({ limit: 200 }));
  });

  it('says that there are no bundles', async () => {
    manager.listBundles.mockResolvedValueOnce({ items: [], total: 0 });
    expect((await pac('bundles')).out).toContain('No policy bundles found');
  });

  it('shows a bundle with its policies and errors', async () => {
    const shown = await pac('show', bundle.id);
    expect(shown.code).toBe(0);
    expect(shown.out).toMatch(/Name: +security-baseline/);
    expect(shown.out).toMatch(/Policies: 1\n +- access\/require-mfa\.rego/);
    expect((await pac('show', broken.id)).out).toContain('missing package declaration');
  });

  it('counts what a sync brought', async () => {
    const { code, out, err } = await pac('sync');
    expect(code).toBe(0);
    expect(out).toContain('1 bundle(s) synced, 1 deployed');
    expect(err).toBe('');
  });

  it('fails when a sync did not deploy every bundle, and names them', async () => {
    const partly = { ...deployment, status: 'invalid', errorCount: 1 };
    manager.syncFromGit.mockResolvedValue({ bundles: [bundle, broken], deployments: [partly] });
    const { code, out, err } = await pac('sync');
    expect(code).toBe(1);
    expect(out).toContain('2 bundle(s) synced, 0 deployed');
    expect(err).toContain('it is invalid: broken (broken@0.1.0)');
    expect(err).toContain('some policies of security-baseline could not be loaded');
    expect((await pac('sync', '--json')).code).toBe(1);
  });

  it('says that sync needs a license', async () => {
    const { code, err } = await runCommand(pacCommand, ['sync'], () =>
      Response.json({ error: 'x', feature: 'compliance_governance' }, { status: 402 })
    );
    expect(code).toBe(1);
    expect(err).toContain('requires an Enterprise license (feature: compliance_governance)');
  });

  it('deploys a bundle', async () => {
    const { code, out } = await pac('deploy', 'security-baseline');
    expect(code).toBe(0);
    expect(out).toContain(`Deployed security-baseline (deployment: ${deployment.id})`);
  });

  it.each([[[]], [['--json']]])('fails when the bundle is invalid %j', async (flags: string[]) => {
    const { code, out, err } = await pac('deploy', 'broken', ...flags);
    expect(code).toBe(1);
    expect(out + err).toContain('missing package declaration');
  });

  it('fails when the server could not load all policies', async () => {
    manager.compileAndDeploy.mockResolvedValueOnce({
      bundle,
      deployment: { ...deployment, status: 'invalid', errorCount: 1 },
    });
    const { code, out, err } = await pac('deploy', 'security-baseline');
    expect(code).toBe(1);
    expect(err).toContain('1 policies could not be loaded');
    expect(out).toBe('');
  });

  it('lists the whole ID of a deployment, which rollback needs', async () => {
    const { out } = await pac('deployments');
    expect(out).toContain(
      `${deployment.id}  security-baseline 1.2.0  deployed  2026-01-02 00:00:00`
    );
  });

  it('says that there are no deployments', async () => {
    manager.listDeployments.mockResolvedValueOnce([]);
    expect((await pac('deployments')).out).toContain('No deployments found');
  });

  it('rolls back to a deployment', async () => {
    const { code, out, requests } = await pac('rollback', 'security-baseline', deployment.id);
    expect(code).toBe(0);
    expect(requests[0]!.body).toEqual({
      bundleName: 'security-baseline',
      targetDeploymentId: deployment.id,
    });
    expect(out).toContain(`Rolled back to ${deployment.id}`);
  });

  it('evaluates a policy', async () => {
    const { code, out, requests } = await pac(
      'evaluate',
      'security.mfa/allow',
      '--input',
      '{"action":"write"}'
    );
    expect(code).toBe(0);
    expect(requests[0]!.body).toEqual({
      policyId: 'security.mfa/allow',
      input: { action: 'write' },
    });
    expect(out).toMatch(/Verdict: +deny/);
    expect(out).toContain('Policy denies action');
  });

  it('refuses input that is not JSON', async () => {
    const { code, err, requests } = await pac('evaluate', 'x', '--input', '{bad json}');
    expect(code).toBe(1);
    expect(err).toContain('Invalid JSON');
    expect(requests).toEqual([]);
  });

  it.each([['show'], ['deploy'], ['rollback'], ['rollback', 'security-baseline'], ['evaluate']])(
    'asks for the missing argument of %s %s',
    async (...argv) => {
      const { code, err, requests } = await pac(...argv.filter(Boolean));
      expect(code).toBe(1);
      expect(err).toContain('Usage: secureyeoman pac');
      expect(requests).toEqual([]);
    }
  );

  it('reports a server that is not there', async () => {
    const { code, err } = await runCommand(pacCommand, ['bundles'], () => {
      throw new Error('Network error');
    });
    expect(code).toBe(1);
    expect(err).toContain('Network error');
  });
});
