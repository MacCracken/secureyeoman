/**
 * Git & GitHub Tools — local git operations and GitHub CLI integration.
 *
 * Requires `git` on PATH. GitHub tools additionally require `gh` CLI
 * authenticated via `gh auth login`.
 *
 * Operations are restricted to repositories under MCP_ALLOWED_PATHS, their git
 * directory and work tree included; with no paths configured every git tool is
 * refused. Refs and file arguments can
 * never be read as git options. A repository's own config cannot run commands
 * through these tools: hooks, fsmonitor, external diff and textconv drivers are
 * switched off, and a repository that configures filter or signing programs is
 * refused.
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpServiceConfig } from '@secureyeoman/shared';
import type { ToolMiddleware } from './index.js';
import { wrapToolHandler, textResponse, errorResponse, type ToolResult } from './tool-utils.js';
import { isAllowedPath } from '../utils/path-guard.js';

const MAX_OUTPUT = 100_000; // truncate output at 100KB
const MAX_BUFFER = 5 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

/** A directory that passed {@link validateCwd}, and the paths its repository must stay in. */
interface WorkDir {
  path: string;
  allowed: string[];
}

function outside(p: string, allowed: string[]): Error {
  return new Error(`Path "${p}" is outside allowed git paths: ${allowed.join(', ')}`);
}

function validateCwd(cwd: string, config: McpServiceConfig): WorkDir {
  const allowed = config.allowedPaths;
  if (allowed.length === 0) {
    throw new Error(
      'Git tools are disabled: set MCP_ALLOWED_PATHS to the repositories they may use'
    );
  }
  const lexical = path.resolve(cwd);
  if (!isAllowedPath(lexical, allowed)) throw outside(lexical, allowed);
  // Resolve symlinks too, so a link inside an allowed path cannot lead outside it.
  let real: string;
  try {
    real = fs.realpathSync(lexical);
  } catch {
    throw new Error(`Path "${lexical}" does not exist`);
  }
  if (!isAllowedPath(real, allowed)) throw outside(real, allowed);
  return { path: real, allowed };
}

/**
 * Refuse a ref, branch or file argument that git would parse as an option:
 * `--output=<file>` on diff/log/show writes an arbitrary file.
 */
function assertNotOption(value: string, what: string): string {
  if (value.startsWith('-')) {
    throw new Error(`Invalid ${what} "${value}": must not start with "-"`);
  }
  return value;
}

/**
 * Settings that keep a repository's own config from running commands: the
 * fsmonitor hook runs on most commands, and hooks run on commit and checkout.
 * A diff inside a submodule would be made without {@link NO_DIFF_DRIVERS}, and a
 * recursive checkout enters submodules that {@link checkRepository} cannot see yet.
 */
const SAFE_SETTINGS = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['diff.submodule', 'short'],
  ['submodule.recurse', 'false'],
] as const;

const SAFE_GIT_CONFIG = SAFE_SETTINGS.flatMap(([key, value]) => ['-c', `${key}=${value}`]);

/** The same settings for the git commands that gh runs, after any the environment has. */
function safeGitEnv(): Record<string, string> {
  const first = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  return Object.fromEntries([
    ['GIT_CONFIG_COUNT', String(first + SAFE_SETTINGS.length)],
    ...SAFE_SETTINGS.flatMap(([key, value], i) => [
      [`GIT_CONFIG_KEY_${first + i}`, key],
      [`GIT_CONFIG_VALUE_${first + i}`, value],
    ]),
  ]) as Record<string, string>;
}

/** Programs that the commands here would run. No switch turns all of them off. */
const PROGRAM_KEYS = [
  'filter\\..*\\.(clean|smudge|process)',
  'hook\\..*\\.command', // since git 2.54, whatever core.hooksPath says
  'gc\\.recentobjectshook', // a commit can start gc
  'gpg\\.(.*\\.)?program',
  'gpg\\.ssh\\.defaultkeycommand',
].join('|');
/** Programs that git runs, or allows, to reach a remote; a partial clone does so on any command. */
const TRANSPORT_KEYS = [
  'core\\.(sshcommand|gitproxy|askpass|alternaterefscommand)',
  'credential\\.(.*\\.)?helper',
  'remote\\..*\\.(uploadpack|receivepack|vcs)',
  'protocol\\.(.*\\.)?allow',
].join('|');

/** Flags for commands that render diffs: no external diff or textconv drivers. */
const NO_DIFF_DRIVERS = ['--no-ext-diff', '--no-textconv'];

interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** More output than `maxBuffer`; the rest is missing. */
  overflowed: boolean;
}

function run(
  cmd: string,
  args: string[],
  cwd: string,
  { env = {}, maxBuffer = MAX_BUFFER }: { env?: Record<string, string>; maxBuffer?: number } = {}
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      cmd === 'git' ? [...SAFE_GIT_CONFIG, ...args] : args,
      { cwd, maxBuffer, timeout: TIMEOUT_MS, env: { ...process.env, ...env } },
      (error, stdout, stderr) => {
        const code = error?.code as string | number | null | undefined;
        const overflowed = code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        if (error && typeof code !== 'number' && !overflowed) {
          const reason = error.killed ? `stopped after ${TIMEOUT_MS / 1000} s` : error.message;
          reject(new Error(`${cmd} ${args[0]}: ${reason}\n${formatResult(stdout, stderr)}`));
          return;
        }
        resolve({ stdout, stderr, exitCode: typeof code === 'number' ? code : 0, overflowed });
      }
    );
  });
}

/**
 * Refuse a repository that lies elsewhere than the directory it was found from:
 * a `.git` file, a symlink, `core.worktree` or `objects/info/alternates` can point anywhere.
 */
async function checkLocation({ path: cwd, allowed }: WorkDir): Promise<void> {
  const ask = (...args: string[]) =>
    run('git', ['rev-parse', '--path-format=absolute', ...args], cwd);
  const data = await ask('--git-dir', '--git-common-dir', '--git-path', 'objects');
  // Outside a repository `git diff` compares any two files of the system.
  if (data.exitCode !== 0) throw new Error(formatResult('', data.stderr));
  const workTree = await ask('--show-toplevel'); // fails in a bare repository
  // Other object directories that this one reads from, and theirs.
  const objects = await run('git', ['count-objects', '-v'], cwd);
  const alternates = [...objects.stdout.matchAll(/^alternate: (.*)$/gm)].map(([, dir]) => dir!);
  for (const place of [
    ...`${data.stdout}${workTree.stdout}`.trimEnd().split('\n'),
    ...alternates,
  ]) {
    const real = fs.realpathSync(place);
    if (!isAllowedPath(real, allowed)) throw outside(real, allowed);
  }
}

/**
 * Refuse a repository whose own config names programs that git would run. Those
 * in the user's or the system's config are trusted. Submodules are included: git
 * runs its commands inside them too.
 *
 * @returns the environment to run the actual command with
 */
async function checkRepository(dir: WorkDir): Promise<Record<string, string>> {
  await checkLocation(dir);
  const cwd = dir.path;
  const pattern = `^(${PROGRAM_KEYS}|${TRANSPORT_KEYS})$`;
  const settings = await run(
    'git',
    ['config', '--includes', '--show-scope', '--name-only', '--get-regexp', pattern],
    cwd
  );
  // 1: no such setting
  if (settings.exitCode > 1) throw new Error(formatResult(settings.stdout, settings.stderr));
  const own = settings.stdout
    .split('\n')
    .filter((line) => /^(local|worktree)\t/.test(line))
    .map((line) => line.slice(line.indexOf('\t') + 1)); // a key can contain tabs too
  const program = own.find((key) => new RegExp(`^(${PROGRAM_KEYS})$`, 'i').test(key));
  if (program) {
    throw new Error(
      `Refused: the config of the repository ${cwd} sets "${program}", a program that git would run. ` +
        'If you trust it, move the setting to your global git config.'
    );
  }

  const env: Record<string, string> = own.length > 0 ? { GIT_ALLOW_PROTOCOL: 'none' } : {};
  for (const submodule of await listSubmodules(cwd)) {
    Object.assign(env, await checkRepository({ ...dir, path: submodule }));
  }
  return env;
}

/** Checked-out submodules of the repository, from its index: .gitmodules may omit some. */
async function listSubmodules(cwd: string): Promise<string[]> {
  const root = await run('git', ['rev-parse', '--show-toplevel'], cwd);
  if (root.exitCode !== 0) return []; // no work tree
  const top = root.stdout.trimEnd();
  const listing = ['ls-files', '--stage', '-z', '--full-name', '--', ':/'];
  const index = await run('git', listing, cwd, { maxBuffer: 50 * MAX_BUFFER });
  if (index.exitCode !== 0 || index.overflowed) {
    throw new Error(`Cannot list the files of ${top}: ${truncate(index.stderr) || 'too many'}`);
  }
  return index.stdout
    .split('\0')
    .filter((entry) => entry.startsWith('160000 '))
    .map((entry) => path.join(top, entry.slice(entry.indexOf('\t') + 1)))
    .filter((dir) => fs.existsSync(path.join(dir, '.git')));
}

async function exec(cmd: 'git' | 'gh', args: string[], dir: WorkDir): Promise<CommandResult> {
  const env = await checkRepository(dir);
  if (cmd === 'gh') Object.assign(env, safeGitEnv());
  return run(cmd, args, dir.path, { env });
}

function truncate(output: string): string {
  return output.length > MAX_OUTPUT ? output.slice(0, MAX_OUTPUT) + '\n...[truncated]' : output;
}

function formatResult(stdout: string, stderr: string): string {
  const parts: string[] = [];
  if (stdout.trim()) parts.push(truncate(stdout).trim());
  if (stderr.trim()) parts.push(`stderr:\n${truncate(stderr).trim()}`);
  return parts.join('\n\n') || '(no output)';
}

/** None of the commands here uses a non-zero exit for a normal outcome. */
async function execTool(cmd: 'git' | 'gh', args: string[], cwd: WorkDir): Promise<ToolResult> {
  const { stdout, stderr, exitCode } = await exec(cmd, args, cwd);
  const output = formatResult(stdout, stderr);
  return exitCode === 0
    ? textResponse(output)
    : errorResponse(`${cmd} ${args[0]} failed with exit code ${exitCode}\n${output}`);
}

export function registerGitTools(
  server: McpServer,
  config: McpServiceConfig,
  middleware: ToolMiddleware
): void {
  // -- Git Tools --

  server.registerTool(
    'git_status',
    {
      description: 'Show working tree status for a git repository',
      inputSchema: {
        cwd: z.string().describe('Path to the git repository'),
        short: z.boolean().default(false).describe('Use short format'),
      },
    },
    wrapToolHandler('git_status', middleware, async (args) => {
      const cwd = validateCwd(args.cwd, config);
      const gitArgs = ['status'];
      if (args.short) gitArgs.push('--short');
      return execTool('git', gitArgs, cwd);
    })
  );

  server.registerTool(
    'git_log',
    {
      description: 'Show commit history',
      inputSchema: {
        cwd: z.string().describe('Path to the git repository'),
        maxCount: z.number().int().min(1).max(100).default(20).describe('Number of commits'),
        oneline: z.boolean().default(true).describe('One line per commit'),
        branch: z.string().optional().describe('Branch or ref to show log for'),
      },
    },
    wrapToolHandler('git_log', middleware, async (args) => {
      const cwd = validateCwd(args.cwd, config);
      const gitArgs = ['log', ...NO_DIFF_DRIVERS, `--max-count=${String(args.maxCount)}`];
      if (args.oneline) gitArgs.push('--oneline');
      if (args.branch) gitArgs.push(assertNotOption(args.branch, 'branch'));
      return execTool('git', gitArgs, cwd);
    })
  );

  server.registerTool(
    'git_diff',
    {
      description: 'Show changes in the working tree or between commits',
      inputSchema: {
        cwd: z.string().describe('Path to the git repository'),
        staged: z.boolean().default(false).describe('Show staged changes (--cached)'),
        ref: z
          .string()
          .optional()
          .describe('Ref or range to diff (e.g. "HEAD~3", "main..feature")'),
        path: z.string().optional().describe('Restrict diff to a specific file or directory'),
        stat: z.boolean().default(false).describe('Show diffstat instead of full diff'),
      },
    },
    wrapToolHandler('git_diff', middleware, async (args) => {
      const cwd = validateCwd(args.cwd, config);
      const gitArgs = ['diff', ...NO_DIFF_DRIVERS];
      if (args.staged) gitArgs.push('--cached');
      if (args.stat) gitArgs.push('--stat');
      if (args.ref) gitArgs.push(assertNotOption(args.ref, 'ref'));
      if (args.path) {
        gitArgs.push('--');
        gitArgs.push(args.path);
      }
      return execTool('git', gitArgs, cwd);
    })
  );

  server.registerTool(
    'git_branch_list',
    {
      description: 'List branches in the repository',
      inputSchema: {
        cwd: z.string().describe('Path to the git repository'),
        all: z.boolean().default(false).describe('Include remote-tracking branches'),
      },
    },
    wrapToolHandler('git_branch_list', middleware, async (args) => {
      const cwd = validateCwd(args.cwd, config);
      const gitArgs = ['branch', '-v'];
      if (args.all) gitArgs.push('-a');
      return execTool('git', gitArgs, cwd);
    })
  );

  server.registerTool(
    'git_commit',
    {
      description: 'Stage files and create a commit',
      inputSchema: {
        cwd: z.string().describe('Path to the git repository'),
        message: z.string().min(1).describe('Commit message'),
        files: z
          .array(z.string())
          .default([])
          .describe('Files to stage and commit, and only those (empty = use current staging area)'),
        all: z.boolean().default(false).describe('Stage all modified/deleted tracked files (-a)'),
      },
    },
    wrapToolHandler('git_commit', middleware, async (args) => {
      const cwd = validateCwd(args.cwd, config);
      if (args.files.length > 0) {
        const added = await execTool('git', ['add', '--', ...args.files], cwd);
        if (added.isError) return added;
      }

      const commitArgs = ['commit', '-m', args.message];
      if (args.all) {
        commitArgs.push('-a');
      } else if (args.files.length > 0) {
        // Without the paths, whatever else is staged would be committed as well.
        commitArgs.push('--', ...args.files);
      }
      return execTool('git', commitArgs, cwd);
    })
  );

  server.registerTool(
    'git_checkout',
    {
      description: 'Switch branches or restore working tree files',
      inputSchema: {
        cwd: z.string().describe('Path to the git repository'),
        ref: z.string().describe('Branch name, tag, or commit to check out'),
        create: z.boolean().default(false).describe('Create a new branch (-b)'),
      },
    },
    wrapToolHandler('git_checkout', middleware, async (args) => {
      const cwd = validateCwd(args.cwd, config);
      const gitArgs = ['checkout'];
      if (args.create) gitArgs.push('-b');
      gitArgs.push(assertNotOption(args.ref, 'ref'));
      return execTool('git', gitArgs, cwd);
    })
  );

  server.registerTool(
    'git_show',
    {
      description: 'Show details of a commit, tag, or other object',
      inputSchema: {
        cwd: z.string().describe('Path to the git repository'),
        ref: z.string().default('HEAD').describe('Commit, tag, or object to show'),
        stat: z.boolean().default(false).describe('Show diffstat only'),
      },
    },
    wrapToolHandler('git_show', middleware, async (args) => {
      const cwd = validateCwd(args.cwd, config);
      const gitArgs = ['show', ...NO_DIFF_DRIVERS];
      if (args.stat) gitArgs.push('--stat');
      gitArgs.push(assertNotOption(args.ref, 'ref'));
      return execTool('git', gitArgs, cwd);
    })
  );

  // -- GitHub CLI Tools --

  server.registerTool(
    'github_pr_list',
    {
      description: 'List pull requests in the current GitHub repository',
      inputSchema: {
        cwd: z.string().describe('Path to the git repository'),
        state: z
          .enum(['open', 'closed', 'merged', 'all'])
          .default('open')
          .describe('PR state filter'),
        limit: z.number().int().min(1).max(100).default(20).describe('Max results'),
        author: z.string().optional().describe('Filter by author'),
        label: z.string().optional().describe('Filter by label'),
      },
    },
    wrapToolHandler('github_pr_list', middleware, async (args) => {
      const cwd = validateCwd(args.cwd, config);
      const ghArgs = ['pr', 'list', '--state', args.state, '--limit', String(args.limit)];
      if (args.author) ghArgs.push('--author', args.author);
      if (args.label) ghArgs.push('--label', args.label);
      return execTool('gh', ghArgs, cwd);
    })
  );

  server.registerTool(
    'github_pr_view',
    {
      description: 'View details of a pull request',
      inputSchema: {
        cwd: z.string().describe('Path to the git repository'),
        number: z.number().int().positive().describe('PR number'),
        comments: z.boolean().default(false).describe('Include comments'),
      },
    },
    wrapToolHandler('github_pr_view', middleware, async (args) => {
      const cwd = validateCwd(args.cwd, config);
      const ghArgs = ['pr', 'view', String(args.number)];
      if (args.comments) ghArgs.push('--comments');
      return execTool('gh', ghArgs, cwd);
    })
  );

  server.registerTool(
    'github_pr_create',
    {
      description: 'Create a pull request',
      inputSchema: {
        cwd: z.string().describe('Path to the git repository'),
        title: z.string().min(1).describe('PR title'),
        body: z.string().default('').describe('PR body/description'),
        base: z.string().optional().describe('Base branch (defaults to repo default)'),
        draft: z.boolean().default(false).describe('Create as draft PR'),
        label: z.array(z.string()).default([]).describe('Labels to add'),
      },
    },
    wrapToolHandler('github_pr_create', middleware, async (args) => {
      const cwd = validateCwd(args.cwd, config);
      const ghArgs = ['pr', 'create', '--title', args.title, '--body', args.body];
      if (args.base) ghArgs.push('--base', args.base);
      if (args.draft) ghArgs.push('--draft');
      for (const label of args.label) {
        ghArgs.push('--label', label);
      }
      return execTool('gh', ghArgs, cwd);
    })
  );

  server.registerTool(
    'github_pr_diff',
    {
      description: 'View the diff of a pull request',
      inputSchema: {
        cwd: z.string().describe('Path to the git repository'),
        number: z.number().int().positive().describe('PR number'),
      },
    },
    wrapToolHandler('github_pr_diff', middleware, async (args) => {
      const cwd = validateCwd(args.cwd, config);
      const ghArgs = ['pr', 'diff', String(args.number)];
      return execTool('gh', ghArgs, cwd);
    })
  );

  server.registerTool(
    'github_issue_list',
    {
      description: 'List issues in the current GitHub repository',
      inputSchema: {
        cwd: z.string().describe('Path to the git repository'),
        state: z.enum(['open', 'closed', 'all']).default('open').describe('Issue state filter'),
        limit: z.number().int().min(1).max(100).default(20).describe('Max results'),
        assignee: z.string().optional().describe('Filter by assignee'),
        label: z.string().optional().describe('Filter by label'),
      },
    },
    wrapToolHandler('github_issue_list', middleware, async (args) => {
      const cwd = validateCwd(args.cwd, config);
      const ghArgs = ['issue', 'list', '--state', args.state, '--limit', String(args.limit)];
      if (args.assignee) ghArgs.push('--assignee', args.assignee);
      if (args.label) ghArgs.push('--label', args.label);
      return execTool('gh', ghArgs, cwd);
    })
  );

  server.registerTool(
    'github_issue_view',
    {
      description: 'View details of an issue',
      inputSchema: {
        cwd: z.string().describe('Path to the git repository'),
        number: z.number().int().positive().describe('Issue number'),
        comments: z.boolean().default(false).describe('Include comments'),
      },
    },
    wrapToolHandler('github_issue_view', middleware, async (args) => {
      const cwd = validateCwd(args.cwd, config);
      const ghArgs = ['issue', 'view', String(args.number)];
      if (args.comments) ghArgs.push('--comments');
      return execTool('gh', ghArgs, cwd);
    })
  );

  server.registerTool(
    'github_issue_create',
    {
      description: 'Create a new issue',
      inputSchema: {
        cwd: z.string().describe('Path to the git repository'),
        title: z.string().min(1).describe('Issue title'),
        body: z.string().default('').describe('Issue body'),
        label: z.array(z.string()).default([]).describe('Labels to add'),
        assignee: z.array(z.string()).default([]).describe('Assignees'),
      },
    },
    wrapToolHandler('github_issue_create', middleware, async (args) => {
      const cwd = validateCwd(args.cwd, config);
      const ghArgs = ['issue', 'create', '--title', args.title, '--body', args.body];
      for (const label of args.label) {
        ghArgs.push('--label', label);
      }
      for (const assignee of args.assignee) {
        ghArgs.push('--assignee', assignee);
      }
      return execTool('gh', ghArgs, cwd);
    })
  );

  server.registerTool(
    'github_repo_view',
    {
      description: 'View repository information',
      inputSchema: {
        cwd: z.string().describe('Path to the git repository'),
      },
    },
    wrapToolHandler('github_repo_view', middleware, async (args) => {
      const cwd = validateCwd(args.cwd, config);
      return execTool('gh', ['repo', 'view'], cwd);
    })
  );
}
