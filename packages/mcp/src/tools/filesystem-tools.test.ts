import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerFilesystemTools } from './filesystem-tools.js';
import type { McpServiceConfig } from '@secureyeoman/shared';
import type { ToolMiddleware } from './index.js';

function noopMiddleware(): ToolMiddleware {
  return {
    rateLimiter: { check: () => ({ allowed: true }), reset: vi.fn(), wrap: vi.fn() },
    inputValidator: { validate: () => ({ valid: true, blocked: false, warnings: [] }) },
    auditLogger: { log: vi.fn(), wrap: (_t: string, _a: unknown, fn: () => unknown) => fn() },
    secretRedactor: { redact: (v: unknown) => v },
  } as unknown as ToolMiddleware;
}

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fs-test-'));
  await fs.writeFile(path.join(tmpDir, 'test.txt'), 'hello world');
  await fs.mkdir(path.join(tmpDir, 'subdir'));
  await fs.writeFile(path.join(tmpDir, 'subdir', 'nested.txt'), 'nested content');
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function makeConfig(overrides?: Partial<McpServiceConfig>): McpServiceConfig {
  return {
    enabled: true,
    port: 3001,
    host: '127.0.0.1',
    transport: 'streamable-http',
    autoRegister: false,
    coreUrl: 'http://127.0.0.1:18789',
    exposeFilesystem: true,
    allowedPaths: [tmpDir],
    rateLimitPerTool: 30,
    logLevel: 'info',
    ...overrides,
  };
}

describe('filesystem-tools', () => {
  async function call(
    tool: string,
    args: Record<string, unknown>,
    overrides?: Partial<McpServiceConfig>
  ) {
    const server = new McpServer({ name: 'test', version: '1.0.0' });
    registerFilesystemTools(server, makeConfig(overrides), noopMiddleware());
    const { globalToolRegistry } = await import('./tool-utils.js');
    return globalToolRegistry.get(tool)!(args);
  }

  describe('path validation', () => {
    it('refuses paths outside the allowed directories, however they are written', async () => {
      await fs.symlink('/etc/passwd', path.join(tmpDir, 'evil-link'));
      for (const target of ['/etc/passwd', `${tmpDir}/../../etc/passwd`, `${tmpDir}/evil-link`]) {
        const result = await call('fs_read', { path: target });
        expect(result.isError, target).toBe(true);
        expect(result.content[0].text, target).toContain('outside allowed paths');
      }
    });

    it('refuses everything while no path is allowed, and accepts any of several', async () => {
      const file = path.join(tmpDir, 'test.txt');
      const refused = await call('fs_read', { path: file }, { allowedPaths: [] });
      expect(refused.isError).toBe(true);
      const read = await call('fs_read', { path: file }, { allowedPaths: ['/nowhere', tmpDir] });
      expect(read.content[0].text).toBe('hello world');
    });
  });

  it('limits the size of what is read and written', async () => {
    const file = path.join(tmpDir, 'large');
    await fs.writeFile(file, '');
    await fs.truncate(file, 10 * 1024 * 1024 + 1);
    expect((await call('fs_read', { path: file })).content[0].text).toContain('too large');
    const content = 'x'.repeat(1024 * 1024 + 1);
    expect((await call('fs_write', { path: file, content })).content[0].text).toContain(
      'too large'
    );
  });

  describe('handlers', () => {
    it('reads and writes inside the allowed path', async () => {
      const read = await call('fs_read', { path: path.join(tmpDir, 'test.txt') });
      expect(read.isError).toBeUndefined();
      expect(read.content[0].text).toBe('hello world');
      const target = path.join(tmpDir, 'new.txt');
      const write = await call('fs_write', { path: target, content: 'written' });
      expect(write.isError).toBeUndefined();
      expect(await fs.readFile(target, 'utf-8')).toBe('written');
    });

    it('refuses every call while MCP_EXPOSE_FILESYSTEM is off', async () => {
      const result = await call(
        'fs_read',
        { path: path.join(tmpDir, 'test.txt') },
        { exposeFilesystem: false }
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('MCP_EXPOSE_FILESYSTEM');
    });

    it('does not admit a sibling that merely shares the prefix', async () => {
      const sibling = `${tmpDir}-secrets`;
      await fs.mkdir(sibling, { recursive: true });
      await fs.writeFile(path.join(sibling, 'key'), 'secret');
      try {
        const result = await call('fs_read', { path: path.join(sibling, 'key') });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('outside allowed paths');
      } finally {
        await fs.rm(sibling, { recursive: true, force: true });
      }
    });

    it('never writes through a symlink out of the allowed path', async () => {
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fs-outside-'));
      try {
        // A linked directory component…
        await fs.symlink(outside, path.join(tmpDir, 'linkdir'));
        const viaDir = await call('fs_write', {
          path: path.join(tmpDir, 'linkdir', 'planted.txt'),
          content: 'x',
        });
        expect(viaDir.isError).toBe(true);
        // …and a dangling link at the final component, whose target a write
        // would create.
        await fs.symlink(path.join(outside, 'created.txt'), path.join(tmpDir, 'dangling'));
        const viaLink = await call('fs_write', {
          path: path.join(tmpDir, 'dangling'),
          content: 'x',
        });
        expect(viaLink.isError).toBe(true);
        expect(await fs.readdir(outside)).toEqual([]);
      } finally {
        await fs.rm(outside, { recursive: true, force: true });
      }
    });
  });

  describe('git directories', () => {
    const git = (cwd: string, ...args: string[]) => {
      const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
      execFileSync('git', [...identity, ...args], { cwd, stdio: 'ignore' });
    };

    it('writes to the work tree of a repository but never to its git directory', async () => {
      const repo = path.join(tmpDir, 'repo');
      await fs.mkdir(repo);
      git(repo, 'init');
      git(repo, 'commit', '--allow-empty', '-m', 'first');
      git(repo, 'worktree', 'add', '../linked');
      git(tmpDir, 'clone', '--bare', repo, 'bare');
      git(tmpDir, 'init', '--separate-git-dir', 'data', 'separate');
      git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '../bare', 'sub');
      await fs.symlink(path.join(repo, '.git', 'hooks'), path.join(tmpDir, 'innocent'));

      const refused = [
        'repo/.git/config',
        'repo/.git/hooks/pre-commit',
        'repo/.git/worktrees/linked/config.worktree',
        'repo/.git/modules/sub/config',
        'repo/sub/.git',
        'linked/.git',
        'bare/config',
        'bare/hooks/pre-commit',
        'data/config',
        'innocent/pre-commit',
        // a new .git file would make the directory a repository
        'subdir/.git',
      ];
      for (const file of refused) {
        const result = await call('fs_write', { path: path.join(tmpDir, file), content: 'x' });
        expect(result.isError, file).toBe(true);
        expect(result.content[0].text, file).toContain('not writable');
      }
      for (const file of ['repo/a.txt', 'repo/.gitignore', 'linked/a.txt', 'repo/sub/a.txt']) {
        const result = await call('fs_write', { path: path.join(tmpDir, file), content: 'x' });
        expect(result.isError, file).toBeUndefined();
      }
    });
  });

  describe('glob search', () => {
    /** What fs_search answers, with paths relative to the base directory. */
    async function search(pattern: string) {
      const { matches, ...rest } = JSON.parse(
        (await call('fs_search', { pattern, path: tmpDir })).content[0].text
      ) as { matches: string[]; truncated: boolean; unreadable: string[] };
      return { ...rest, matches: matches.map((file) => path.relative(tmpDir, file)).sort() };
    }

    beforeEach(async () => {
      await fs.mkdir(path.join(tmpDir, 'subdir', 'deep'));
      await fs.writeFile(path.join(tmpDir, 'subdir', 'deep', 'more.txt'), '');
    });

    it.each([
      ['*.txt', ['subdir/deep/more.txt', 'subdir/nested.txt', 'test.txt']],
      ['subdir/*.txt', ['subdir/nested.txt']],
      ['**/*.txt', ['subdir/deep/more.txt', 'subdir/nested.txt', 'test.txt']],
      ['subdir/**/more.txt', ['subdir/deep/more.txt']],
      ['subdir/**', ['subdir/deep/more.txt', 'subdir/nested.txt']],
      ['subdir/????.txt', []],
      ['test?txt', ['test.txt']],
      ['t.*', []],
    ])('%s finds %j', async (pattern, expected) => {
      expect(await search(pattern)).toEqual({
        matches: expected,
        truncated: false,
        unreadable: [],
      });
    });

    it('goes on after a directory it may not read, and says so', async () => {
      const closed = path.join(tmpDir, 'subdir', 'deep');
      await fs.chmod(closed, 0o000);
      try {
        expect(await search('*.txt')).toEqual({
          matches: ['subdir/nested.txt', 'test.txt'],
          truncated: false,
          unreadable: [closed],
        });
      } finally {
        await fs.chmod(closed, 0o700);
      }
    });

    it('says when there are more matches than it returns', async () => {
      const names = Array.from({ length: 101 }, (_, i) => path.join(tmpDir, `${i}.log`));
      await Promise.all(names.map((name) => fs.writeFile(name, '')));
      const result = await search('*.log');
      expect(result.matches).toHaveLength(100);
      expect(result.truncated).toBe(true);
    });
  });
});
