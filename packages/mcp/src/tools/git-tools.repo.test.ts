/**
 * Git tools on real repositories: what a repository's own config may run, and
 * what the tools report and commit.
 */

import { describe, it, expect, afterAll, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { McpServiceConfig } from '@secureyeoman/shared';
import { registerGitTools } from './git-tools.js';

type Handler = (args: Record<string, unknown>) => Promise<{
  content: { text: string }[];
  isError?: boolean;
}>;

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-repos-')));
const bin = path.join(root, 'bin');
/** Created by any program that a hostile config gets to run. */
const PWNED = path.join(root, 'pwned');
const run = `touch ${PWNED}`;

const originalEnv = { ...process.env };
const globalConfig = path.join(root, 'gitconfig');
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: globalConfig,
  GIT_CONFIG_NOSYSTEM: '1',
  PATH: `${bin}:${process.env.PATH}`,
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd }).toString();
const write = (repo: string, file: string, text: string) => {
  fs.writeFileSync(path.join(repo, file), text);
};

function register(tools: Map<string, Handler>, allowedPaths: string[]): void {
  registerGitTools(
    { registerTool: (name: string, _: unknown, h: Handler) => tools.set(name, h) } as never,
    { allowedPaths } as McpServiceConfig,
    {
      rateLimiter: { check: () => ({ allowed: true }) },
      inputValidator: { validate: () => ({ blocked: false }) },
      auditLogger: { wrap: (_n: string, _a: unknown, fn: () => unknown) => fn() },
      secretRedactor: { redact: (v: unknown) => v },
    } as never
  );
}
const tools = new Map<string, Handler>();
register(tools, [root]);

let repo: string;
let count = 0;
beforeEach(() => {
  fs.rmSync(PWNED, { force: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    globalConfig,
    '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n'
  );
  repo = path.join(root, `repo-${++count}`);
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  write(repo, 'a.txt', 'aaaa\n');
  write(repo, 'other.txt', 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
});

afterAll(() => {
  process.env = originalEnv;
  fs.rmSync(root, { recursive: true, force: true });
});

const commands: [string, Record<string, unknown>][] = [
  ['git_status', { short: true }],
  ['git_diff', { staged: false, stat: true }],
  ['git_commit', { message: 'm', files: [], all: true }],
  ['git_commit', { message: 'm', files: ['a.txt'], all: false }],
  ['git_checkout', { ref: 'HEAD', create: false }],
  ['git_log', { maxCount: 1, oneline: false }],
  ['git_show', { ref: 'HEAD', stat: false }],
];

describe('programs named in the config of a repository', () => {
  /** Run every tool; give back what they said. */
  async function runAll(cwd: string): Promise<string[]> {
    const texts: string[] = [];
    for (const [tool, args] of commands) {
      const result = await tools.get(tool)!({ cwd, ...args });
      expect(fs.existsSync(PWNED), tool).toBe(false);
      texts.push(`${result.isError ? 'ERROR ' : ''}${result.content[0]!.text}`);
    }
    return texts;
  }

  it.each(['clean', 'smudge', 'process'])('refuses a %s filter', async (kind) => {
    git(repo, 'config', `filter.x.${kind}`, run);
    write(repo, '.git/info/attributes', '* filter=x\n');
    write(repo, 'a.txt', 'bbbb\n');
    for (const text of await runAll(repo)) {
      expect(text).toMatch(/^ERROR .*Refused/);
      expect(text).toContain(`filter.x.${kind}`);
    }
  });

  it('refuses a filter from an included file and from a worktree config', async () => {
    write(repo, 'evil.config', `[filter "x"]\n\tclean = ${run}\n`);
    git(repo, 'config', 'include.path', '../evil.config');
    write(repo, '.git/info/attributes', '* filter=x\n');
    write(repo, 'a.txt', 'bbbb\n');
    for (const text of await runAll(repo)) expect(text).toContain('Refused');

    git(repo, 'config', '--unset', 'include.path');
    git(repo, 'config', 'extensions.worktreeConfig', 'true');
    git(repo, 'config', '--worktree', 'filter.x.clean', run);
    for (const text of await runAll(repo)) expect(text).toContain('Refused');
  });

  it.each([['gpg.program'], ['gpg.ssh.program'], ['gpg.ssh.defaultKeyCommand']])(
    'refuses %s with forced signatures',
    async (key) => {
      git(repo, 'config', key, run);
      git(repo, 'config', 'commit.gpgSign', 'true');
      git(repo, 'config', 'gpg.format', key.includes('ssh') ? 'ssh' : 'openpgp');
      git(repo, 'config', 'format.pretty', '%G?');
      write(repo, 'a.txt', 'bbbb\n');
      for (const text of await runAll(repo)) expect(text).toContain('Refused');
    }
  );

  it.each(['hook.x.command', 'hook.a\tb.command'])('refuses the hook %j', async (key) => {
    git(repo, 'config', key, run);
    git(repo, 'config', key.replace('command', 'event'), 'pre-commit');
    write(repo, 'a.txt', 'bbbb\n');
    for (const text of await runAll(repo)) expect(text).toContain('Refused');
  });

  it('refuses a program that the gc after a commit would run', async () => {
    write(repo, 'a.txt', 'bbbb\n');
    git(repo, 'repack', '-q');
    git(repo, 'commit', '-qam', 'second');
    git(repo, 'repack', '-q');
    execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: 'unreachable' });
    await new Promise((resolve) => setTimeout(resolve, 2100));
    for (const [key, value] of [
      ['gc.auto', '1'],
      ['gc.autoPackLimit', '1'],
      ['gc.autoDetach', 'false'],
      ['gc.pruneExpire', '1.second.ago'],
      ['gc.recentObjectsHook', run],
    ] as const) {
      git(repo, 'config', key, value);
    }
    write(repo, 'a.txt', 'cccc\n');
    for (const text of await runAll(repo)) expect(text).toContain('Refused');
  });

  function addSubmodule(): string {
    const sub = path.join(repo, 'sub');
    fs.mkdirSync(sub);
    git(sub, 'init', '-q');
    write(sub, 'f', 'aaaa\n');
    git(sub, 'add', 'f');
    git(sub, 'commit', '-qm', 's');
    git(repo, '-c', 'advice.addEmbeddedRepo=false', 'add', 'sub');
    git(repo, 'commit', '-qm', 'with sub');
    return sub;
  }

  it('refuses a filter in the config of a submodule', async () => {
    const sub = addSubmodule();
    expect((await tools.get('git_status')!({ cwd: repo, short: true })).isError).toBeUndefined();

    git(sub, 'config', 'filter.x.clean', run);
    write(sub, '.git/info/attributes', '* filter=x\n');
    write(sub, 'f', 'bbbb\n');
    for (const text of await runAll(repo)) expect(text).toContain('Refused');
  });

  it('never diffs inside a submodule, where its external diff would run', async () => {
    const sub = addSubmodule();
    git(repo, 'config', 'diff.submodule', 'diff');
    git(sub, 'config', 'diff.external', run);
    write(sub, 'f', 'bbbb\n');
    git(sub, 'commit', '-qam', 's2');
    const texts = await runAll(repo); // commits the new state of the submodule, then shows it
    expect(texts.at(-1)).toContain('+Subproject commit');
  });

  it('checks a branch out without entering a submodule that only this branch has', async () => {
    const sub = addSubmodule();
    write(repo, '.gitmodules', '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n');
    git(repo, 'add', '.gitmodules');
    git(repo, 'commit', '-qm', 'as a submodule');
    git(repo, 'submodule', '--quiet', 'absorbgitdirs');
    git(repo, 'branch', 'with-sub');
    git(repo, 'rm', '-qf', 'sub');
    git(repo, 'commit', '-qam', 'without sub');
    fs.rmSync(sub, { recursive: true, force: true });
    git(repo, 'config', 'submodule.recurse', 'true');
    git(repo, 'config', 'submodule.sub.active', 'true');
    const hidden = path.join(repo, '.git/modules/sub');
    git(root, 'config', '-f', path.join(hidden, 'config'), 'filter.x.smudge', run);
    fs.writeFileSync(path.join(hidden, 'info/attributes'), '* filter=x\n');

    const result = await tools.get('git_checkout')!({ cwd: repo, ref: 'with-sub', create: false });
    expect(result.isError, result.content[0]!.text).toBeUndefined();
    expect(fs.existsSync(PWNED)).toBe(false);
  });

  it('does not contact a remote through a program that the repository names', async () => {
    git(repo, 'config', 'uploadpack.allowFilter', 'true');
    write(repo, 'a.txt', 'bbbb\n');
    git(repo, 'commit', '-qam', 'second');
    const clone = path.join(root, `clone-${count}`);
    git(root, 'clone', '-q', '--filter=blob:none', `file://${repo}`, clone);
    git(clone, 'config', 'remote.origin.uploadpack', `${run}; git-upload-pack`);

    // The old version of a.txt is not in the clone, so git tries to fetch it.
    const result = await tools.get('git_show')!({ cwd: clone, ref: 'HEAD', stat: false });
    expect(result.isError).toBe(true);
    expect(fs.existsSync(PWNED)).toBe(false);
  });

  it('works with filters from the global config, and with a deploy key', async () => {
    fs.appendFileSync(globalConfig, '[filter "up"]\n\tclean = tr a-z A-Z\n');
    write(repo, '.gitattributes', '*.up filter=up\n');
    write(repo, 'x.up', 'loud\n');
    git(repo, 'config', 'core.sshCommand', 'ssh -i deploy_key');
    const result = await tools.get('git_commit')!({
      cwd: repo,
      message: 'filtered',
      files: ['.gitattributes', 'x.up'],
      all: false,
    });
    expect(result.isError, result.content[0]!.text).toBeUndefined();
    expect(git(repo, 'show', 'HEAD:x.up')).toBe('LOUD\n');
  });

  it('protects the git commands that gh runs', async () => {
    fs.writeFileSync(
      path.join(bin, 'gh'),
      '#!/bin/sh\ngit status --short && git config core.hooksPath\n'
    );
    fs.chmodSync(path.join(bin, 'gh'), 0o755);
    git(repo, 'config', 'core.fsmonitor', run);
    git(repo, 'config', 'core.hooksPath', '/evil');
    write(repo, 'a.txt', 'bbbb\n');
    const view = () => tools.get('github_repo_view')!({ cwd: repo });
    const result = await view();
    expect(result.content[0]!.text).toContain('M a.txt');
    expect(result.content[0]!.text).toContain('/dev/null');
    expect(fs.existsSync(PWNED)).toBe(false);

    git(repo, 'config', 'filter.x.clean', run);
    expect((await view()).content[0]!.text).toContain('Refused');
  });
});

describe('repositories that point elsewhere', () => {
  const inside = path.join(root, 'inside');
  const guarded = new Map<string, Handler>();
  register(guarded, [inside]);

  beforeEach(() => {
    fs.rmSync(inside, { recursive: true, force: true });
    fs.mkdirSync(inside);
  });

  /** `repo` lies outside the allowed path here. */
  async function expectRefused(cwd: string): Promise<void> {
    write(repo, 'a.txt', 'bbbb\n');
    for (const [tool, args] of commands) {
      const result = await guarded.get(tool)!({ cwd, ...args });
      expect(result.isError, tool).toBe(true);
      expect(result.content[0]!.text, tool).toContain('outside allowed git paths');
    }
    expect(git(repo, 'log', '--format=%s').trim()).toBe('first');
  }

  it('refuses a .git file and a .git link to a repository outside', async () => {
    write(inside, '.git', `gitdir: ${repo}/.git\n`);
    await expectRefused(inside);
    fs.rmSync(path.join(inside, '.git'));
    fs.symlinkSync(path.join(repo, '.git'), path.join(inside, '.git'));
    await expectRefused(inside);
  });

  it('refuses a work tree and objects outside', async () => {
    git(root, 'clone', '-q', repo, inside);
    git(inside, 'config', 'core.worktree', repo);
    await expectRefused(inside);
    git(inside, 'config', '--unset', 'core.worktree');
    fs.rmSync(path.join(inside, '.git/objects'), { recursive: true });
    fs.symlinkSync(path.join(repo, '.git/objects'), path.join(inside, '.git/objects'));
    await expectRefused(inside);
  });

  it('refuses objects borrowed from a repository outside, also by a detour', async () => {
    git(root, 'clone', '-q', '--shared', repo, path.join(inside, 'first'));
    await expectRefused(path.join(inside, 'first'));
    git(root, 'clone', '-q', '--shared', path.join(inside, 'first'), path.join(inside, 'second'));
    await expectRefused(path.join(inside, 'second'));
  });

  it('works with objects borrowed from an allowed repository', async () => {
    git(root, 'clone', '-q', repo, path.join(inside, 'first'));
    git(root, 'clone', '-q', '--shared', path.join(inside, 'first'), path.join(inside, 'second'));
    const cwd = path.join(inside, 'second');
    const result = await guarded.get('git_log')!({ cwd, maxCount: 1, oneline: true });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain('first');
  });

  it('works with a linked worktree when both parts are allowed', async () => {
    git(root, 'clone', '-q', repo, path.join(inside, 'main'));
    git(path.join(inside, 'main'), 'worktree', 'add', '-q', '../linked');
    const cwd = path.join(inside, 'linked');
    const result = await guarded.get('git_log')!({ cwd, maxCount: 1, oneline: true });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain('first');
  });

  it('does not compare arbitrary files where there is no repository', async () => {
    write(repo, 'secret.txt', 'top secret\n');
    const result = await guarded.get('git_diff')!({
      cwd: inside,
      ref: path.join(repo, 'secret.txt'),
      path: '/dev/null',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).not.toContain('top secret');
  });
});

describe('results', () => {
  it('commits nothing when a file cannot be added', async () => {
    write(repo, 'other.txt', 'two\n');
    git(repo, 'add', 'other.txt');
    write(repo, 'a.txt', 'bbbb\n');
    const result = await tools.get('git_commit')!({
      cwd: repo,
      message: 'only a.txt',
      files: ['a.txt', 'typo.txt'],
      all: false,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('typo.txt');
    expect(git(repo, 'log', '--format=%s').trim()).toBe('first');
  });

  it('commits only the given files, new ones included, and keeps the rest staged', async () => {
    write(repo, 'other.txt', 'two\n');
    git(repo, 'add', 'other.txt');
    write(repo, 'a.txt', 'bbbb\n');
    write(repo, 'new.txt', 'new\n');
    const result = await tools.get('git_commit')!({
      cwd: repo,
      message: 'two files',
      files: ['a.txt', 'new.txt'],
      all: false,
    });
    expect(result.isError, result.content[0]!.text).toBeUndefined();
    expect(git(repo, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe('a.txt\nnew.txt');
    expect(git(repo, 'diff', '--cached', '--name-only').trim()).toBe('other.txt');
  });

  it.each([
    ['git_checkout', { ref: 'no-such-branch', create: false }, 'no-such-branch'],
    ['git_commit', { message: 'm', files: [], all: false }, 'nothing to commit'],
    ['git_show', { ref: 'no-such-ref', stat: false }, 'no-such-ref'],
  ])('reports a failed %s as an error, with the reason', async (tool, args, reason) => {
    const result = await tools.get(tool)!({ cwd: repo, ...args });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('exit code');
    expect(result.content[0]!.text).toContain(reason);
  });

  it('reports a failed gh command as an error', async () => {
    fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho "no pull request" >&2\nexit 1\n');
    fs.chmodSync(path.join(bin, 'gh'), 0o755);
    const result = await tools.get('github_pr_view')!({ cwd: repo, number: 1, comments: false });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('no pull request');
  });

  it('shows the log of a bare repository', async () => {
    const bare = path.join(root, `bare-${count}.git`);
    git(root, 'clone', '-q', '--bare', repo, bare);
    const result = await tools.get('git_log')!({ cwd: bare, maxCount: 5, oneline: true });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain('first');
  });
});
