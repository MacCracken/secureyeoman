/**
 * Search and replace of the editor on real files, with the real grep.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeLogger } from '../logging/logger.js';
import { registerSearchRoutes } from './search-routes.js';

try {
  initializeLogger({ level: 'error', format: 'json', output: [] });
} catch {
  // Already initialized
}

/** Nothing is locked for root. */
const isRoot = process.getuid?.() === 0;

describe('search and replace in files', () => {
  let app: FastifyInstance;
  let root: string;
  let project: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sy-search-'));
    project = join(root, 'project');
    mkdirSync(project);
    mkdirSync(join(root, 'project-2'));
    writeFileSync(join(project, 'a.txt'), 'needle one\n');
    writeFileSync(join(project, 'locked.txt'), 'needle two\n');
    writeFileSync(join(project, 'z.txt'), 'needle three\n');
    writeFileSync(join(root, 'project-2', 'b.txt'), 'needle four\n');
    symlinkSync(join(root, 'project-2', 'b.txt'), join(project, 'link.txt'));
    symlinkSync('/etc', join(project, 'etc'));
    chmodSync(join(project, 'locked.txt'), 0o000);
    app = Fastify();
    registerSearchRoutes(app);
  });

  afterEach(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });

  const search = (payload: object) =>
    app.inject({ method: 'POST', url: '/api/v1/editor/search', payload });
  const replace = (payload: object) =>
    app.inject({ method: 'POST', url: '/api/v1/editor/replace', payload });

  it.skipIf(isRoot)('finds the matches of the files it can read', async () => {
    const res = await search({ query: 'needle', cwd: project });
    expect(res.statusCode).toBe(200);
    const files = (res.json().matches as { file: string }[]).map((m) => m.file);
    expect(files.sort()).toEqual(['a.txt', 'z.txt']);
  });

  it('reports a search that failed', async () => {
    expect((await search({ query: '[', regex: true, cwd: project })).statusCode).toBe(500);
  });

  it.each(['/etc', '/', '/usr/share', '/tmp/../etc', '/proc/self'])(
    'does not search or replace in %s',
    async (cwd) => {
      expect((await search({ query: 'root', cwd })).statusCode).toBe(403);
      const payload = { search: 'root', replace: 'r00t', files: ['passwd'], cwd };
      expect((await replace(payload)).statusCode).toBe(403);
    }
  );

  // The working folder of a systemd service that names none
  it('does not open the host when the server was started in the root folder', async () => {
    symlinkSync('/', join(project, 'root'));
    vi.spyOn(process, 'cwd').mockReturnValue('/');
    try {
      for (const cwd of ['/', '/etc', '/usr/share', join(project, 'root')]) {
        expect((await search({ query: 'root', cwd })).statusCode).toBe(403);
        const payload = { search: 'root', replace: 'r00t', files: ['etc/passwd'], cwd };
        expect((await replace(payload)).statusCode).toBe(403);
      }
      expect((await search({ query: 'needle', cwd: project })).statusCode).toBe(200);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('does not follow a link out of the allowed folders', async () => {
    expect((await search({ query: 'root', cwd: join(project, 'etc') })).statusCode).toBe(403);
  });

  it.skipIf(isRoot)('changes the files it can, and says which it could not', async () => {
    const files = ['a.txt', 'locked.txt', 'z.txt'];
    const res = await replace({ cwd: project, search: 'needle', replace: 'pin', files });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      files: [
        { file: 'a.txt', replacements: 1 },
        { file: 'locked.txt', replacements: 0, skipped: expect.any(String) },
        { file: 'z.txt', replacements: 1 },
      ],
      totalReplacements: 2,
    });
    expect(readFileSync(join(project, 'z.txt'), 'utf8')).toBe('pin three\n');
  });

  it('changes no file outside the folder', async () => {
    const files = ['../project-2/b.txt', 'link.txt'];
    const res = await replace({ cwd: project, search: 'needle', replace: 'pin', files });

    expect(res.json().totalReplacements).toBe(0);
    expect(readFileSync(join(root, 'project-2', 'b.txt'), 'utf8')).toBe('needle four\n');
  });
});
