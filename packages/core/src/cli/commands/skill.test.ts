import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketplaceManager } from '../../marketplace/manager.js';
import { registerMarketplaceRoutes } from '../../marketplace/marketplace-routes.js';
import { gatewayError, runCommand, servedBy, type Answer } from '../__tests__/run-command.js';
import { skillCommand } from './skill.js';

const skill = {
  id: 'sk-1',
  name: 'Code Review',
  source: 'community',
  category: 'dev',
  version: '1.2.0',
  description: 'Automated code review skill',
};
const synced = {
  added: 2,
  updated: 1,
  skipped: 4,
  removed: 0,
  errors: [] as string[],
  workflowsAdded: 0,
};

const manager = {
  search: vi.fn(async () => ({
    skills: [
      skill,
      { id: 'sk-2', name: 'Scan', source: 'builtin', category: 'security' },
      { id: 'sk-3', name: 'Custom Tool', source: 'user', category: 'custom' },
    ],
    total: 140,
  })),
  getSkill: vi.fn(async (id: string) => (id === 'sk-1' ? skill : null)),
  install: vi.fn(async (id: string) => id === 'sk-1'),
  uninstall: vi.fn(async (id: string) => id === 'sk-1'),
  syncFromCommunity: vi.fn(async () => synced),
};

let server: Answer;
beforeEach(async () => {
  vi.clearAllMocks();
  const app = Fastify();
  registerMarketplaceRoutes(app, {
    marketplaceManager: manager as unknown as MarketplaceManager,
  });
  await app.ready();
  server = servedBy(app);
});

const skillCli = (...argv: string[]) => runCommand(skillCommand, argv, server);

describe('skill', () => {
  it.each(['--help', '-h'])('shows help with %s', async (flag) => {
    const { code, out } = await skillCli(flag);
    expect(code).toBe(0);
    expect(out).toContain('Usage:');
    expect(out).toContain('install');
  });

  it.each([[], ['unknown']])('refuses an unknown subcommand: %s', async (...argv) => {
    const { code, err } = await skillCli(...argv);
    expect(code).toBe(1);
    expect(err).toContain('Unknown subcommand');
  });

  it('lists skills and says when there are more', async () => {
    const { code, out } = await skillCli('list', '--query', 'a&b', '--category', 'dev');
    expect(manager.search).toHaveBeenCalledWith('a&b', 'dev', 100, 0, undefined, undefined);
    expect(code).toBe(0);
    expect(out).toContain('Marketplace Skills (3 of 140)');
    expect(out).toContain('Code Review');
    expect(out).toContain('Custom Tool');
  });

  it('says that there are no skills', async () => {
    manager.search.mockResolvedValueOnce({ skills: [], total: 0 });
    expect((await skillCli('list')).out).toContain('No skills found');
  });

  it('shows a skill of the gateway and of sy-core', async () => {
    const { code, out } = await skillCli('show', 'sk-1');
    expect(code).toBe(0);
    expect(out).toContain('Code Review');
    expect(out).toContain('1.2.0');
    expect(out).toContain('Automated code review skill');
    expect((await runCommand(skillCommand, ['show', 'sk-1'], () => skill)).out).toBe(out);
  });

  it('installs and uninstalls', async () => {
    expect((await skillCli('install', 'sk-1')).out).toContain('Installed skill sk-1');
    expect(manager.install).toHaveBeenCalledWith('sk-1', undefined);
    expect((await skillCli('uninstall', 'sk-1')).out).toContain('Uninstalled skill sk-1');
    expect(manager.uninstall).toHaveBeenCalledWith('sk-1', undefined);
  });

  it.each(['show', 'install', 'uninstall'])('%s needs the ID', async (sub) => {
    const { code, err } = await skillCli(sub);
    expect(code).toBe(1);
    expect(err).toContain(`Usage: secureyeoman skill ${sub} <id>`);
  });

  it.each(['show', 'install', 'uninstall'])('%s shows why the server refuses', async (sub) => {
    const { code, err, requests } = await skillCli(sub, 'a/b');
    expect(requests[0]!.path).toContain('/api/v1/marketplace/a%2Fb');
    expect(code).toBe(1);
    expect(err).toContain('skill: Skill not found (HTTP 404)');
  });

  it('says what a sync changed', async () => {
    const { code, out } = await skillCli('sync');
    expect(code).toBe(0);
    expect(out).toContain('2 added, 1 updated, 0 removed, 4 skipped');
  });

  it('fails when the sync failed', async () => {
    const failed = { ...synced, errors: ['Path not found: /srv/community'] };
    manager.syncFromCommunity.mockResolvedValue(failed);
    const { code, err } = await skillCli('sync');
    expect(code).toBe(1);
    expect(err).toContain('Path not found: /srv/community');
    const json = await skillCli('sync', '--json');
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toEqual(failed);
    manager.syncFromCommunity.mockResolvedValue(synced);
  });

  it.each([['list'], ['show', 'sk-1'], ['install', 'sk-1'], ['uninstall', 'sk-1'], ['sync']])(
    'prints JSON and sends the token: %s',
    async (...argv) => {
      const { code, out, requests } = await skillCli('--json', ...argv, '--token', 'jwt');
      expect(code).toBe(0);
      expect(() => JSON.parse(out)).not.toThrow();
      expect(requests[0]!.headers.Authorization).toBe('Bearer jwt');
    }
  );

  it('shows why list and sync are refused', async () => {
    for (const sub of ['list', 'sync']) {
      const { code, err } = await runCommand(skillCommand, [sub], () =>
        gatewayError(403, 'Forbidden', 'No access')
      );
      expect(code).toBe(1);
      expect(err).toContain('No access (HTTP 403)');
    }
  });

  it('shows a network error', async () => {
    const { code, err } = await runCommand(skillCommand, ['list'], () => {
      throw new Error('Network error');
    });
    expect(code).toBe(1);
    expect(err).toContain('Network error');
  });
});
