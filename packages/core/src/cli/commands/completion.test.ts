import { globSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { describe, it, expect } from 'vitest';
import { runCommand } from '../__tests__/run-command.js';
import type { Command } from '../router.js';
import { defaultBaseUrl } from '../utils.js';
import { COMMAND_NAMES, completionCommand } from './completion.js';

const cliSource = readFileSync(new URL('../../cli.ts', import.meta.url), 'utf-8');

function createStreams() {
  let stdoutBuf = '';
  let stderrBuf = '';
  const stdout = {
    write: (s: string) => {
      stdoutBuf += s;
      return true;
    },
  } as NodeJS.WritableStream;
  const stderr = {
    write: (s: string) => {
      stderrBuf += s;
      return true;
    },
  } as NodeJS.WritableStream;
  return { stdout, stderr, getStdout: () => stdoutBuf, getStderr: () => stderrBuf };
}

describe('completion command', () => {
  it('knows the names and short names of all commands of the CLI, and no others', () => {
    const names = [...cliSource.matchAll(/^ {2}name: '([^']+)'/gm)].map((m) => m[1]!);
    const aliases = [...cliSource.matchAll(/^ {2}aliases: \[([^\]]*)\]/gm)].flatMap((m) =>
      [...m[1]!.matchAll(/'([^']+)'/g)].map((a) => a[1]!)
    );
    expect(names.length).toBeGreaterThan(50);
    expect([...COMMAND_NAMES].sort()).toEqual([...names, ...aliases].sort());
  });

  it.each([
    ['role', ['revoke', 'assignments'], ['unassign']],
    ['extension', ['hooks', 'webhooks', 'discover', 'remove'], ['enable', 'disable']],
    ['config', ['validate', 'get', 'set'], []],
    ['start', ['--log-level', '--tls', '--dashboard-dist'], []],
  ])('offers the arguments of %s in bash', async (name, offered, unknown) => {
    const { out } = await runCommand(completionCommand, ['bash']);
    const block = new RegExp(`^    ${name}(\\|\\w+)*\\)\\n([^;]*);;`, 'm').exec(out)![2]!;
    const words = block.split(/[\s"=]+/);
    expect(words).toEqual(expect.arrayContaining(offered));
    for (const word of unknown) expect(words).not.toContain(word);
  });

  it('offers the flags of the help of each command, which name the real default server', async () => {
    const { out } = await runCommand(completionCommand, ['bash']);
    const offered = [...out.matchAll(/^ {4}([\w-]+)[^\n]*\)\n.*\n {6}flags="([^"]*)"/gm)].map(
      ([, name, flags]) => [name!, flags!.split(' ').sort()] as const
    );
    const helped = new Map<string, string[]>();
    for (const file of globSync('!(*.test).ts', { cwd: import.meta.dirname })) {
      const module = (await import(`../commands/${basename(file, '.ts')}.ts`)) as object;
      for (const command of Object.values(module) as Command[]) {
        if (typeof command?.run !== 'function') continue;
        const help = (await runCommand(command, ['--help'])).out;
        // An example of an alias has flags of another command in quotes.
        const flags = help.replaceAll(/"[^"]*"/g, '').match(/(?<![\w-])--[a-z][a-z-]*/g) ?? [];
        helped.set(command.name, [...new Set([...flags, '--help'])].sort());
        for (const [, url] of help.matchAll(/Server URL.*(http[^)\s]*)/g)) {
          expect(`${command.name} ${url!}`).toBe(`${command.name} ${defaultBaseUrl()}`);
        }
      }
    }
    expect(Object.fromEntries(offered.filter(([name]) => name !== 'help'))).toEqual(
      Object.fromEntries(helped)
    );
  });

  it('registers the zsh function when the script is sourced', async () => {
    const { out } = await runCommand(completionCommand, ['zsh']);
    // Called outside of a completion, _arguments only prints an error.
    expect(out).toContain('else\n  compdef _secureyeoman secureyeoman\nfi\n');
  });

  it('should print help with --help', async () => {
    const { stdout, stderr, getStdout } = createStreams();
    const code = await completionCommand.run({ argv: ['--help'], stdout, stderr });
    expect(code).toBe(0);
    expect(getStdout()).toContain('bash');
    expect(getStdout()).toContain('zsh');
    expect(getStdout()).toContain('fish');
  });

  it('should print help with no args', async () => {
    const { stdout, stderr, getStdout } = createStreams();
    const code = await completionCommand.run({ argv: [], stdout, stderr });
    expect(code).toBe(0);
    expect(getStdout()).toContain('bash');
  });

  it('should generate bash completion script', async () => {
    const { stdout, stderr, getStdout } = createStreams();
    const code = await completionCommand.run({ argv: ['bash'], stdout, stderr });
    expect(code).toBe(0);
    const out = getStdout();
    expect(out).toContain('_secureyeoman_completions');
    expect(out).toContain('-F _secureyeoman_completions secureyeoman');
    expect(out).toContain('health');
    expect(out).toContain('config');
    expect(out).toContain('plugin');
    expect(out).toContain('completion');
  });

  it('should generate zsh completion script', async () => {
    const { stdout, stderr, getStdout } = createStreams();
    const code = await completionCommand.run({ argv: ['zsh'], stdout, stderr });
    expect(code).toBe(0);
    const out = getStdout();
    expect(out).toContain('#compdef secureyeoman');
    expect(out).toContain('_secureyeoman');
    expect(out).toContain('_arguments');
    expect(out).toContain('plugin');
  });

  it('should generate fish completion script', async () => {
    const { stdout, stderr, getStdout } = createStreams();
    const code = await completionCommand.run({ argv: ['fish'], stdout, stderr });
    expect(code).toBe(0);
    const out = getStdout();
    expect(out).toContain('complete -c secureyeoman');
    expect(out).toContain('plugin');
    expect(out).toContain('completion');
    expect(out).toContain('health');
  });

  it('should return 1 for unknown shell', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await completionCommand.run({ argv: ['powershell'], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('Unknown shell');
    expect(getStderr()).toContain('powershell');
  });

  it('should include all core commands in bash script', async () => {
    const { stdout, stderr, getStdout } = createStreams();
    await completionCommand.run({ argv: ['bash'], stdout, stderr });
    const out = getStdout();
    for (const cmd of [
      'start',
      'health',
      'config',
      'integration',
      'role',
      'model',
      'policy',
      'plugin',
      'completion',
    ]) {
      expect(out).toContain(cmd);
    }
  });

  it('should include agents, mcp-server, tui, security, agnostic, and migrate in bash script', async () => {
    const { stdout, stderr, getStdout } = createStreams();
    await completionCommand.run({ argv: ['bash'], stdout, stderr });
    const out = getStdout();
    for (const cmd of ['agents', 'mcp-server', 'tui', 'security', 'agnostic', 'migrate']) {
      expect(out, `expected bash script to contain "${cmd}"`).toContain(cmd);
    }
  });

  it('should include agents, mcp-server, and security subcommands in zsh script', async () => {
    const { stdout, stderr, getStdout } = createStreams();
    await completionCommand.run({ argv: ['zsh'], stdout, stderr });
    const out = getStdout();
    expect(out).toContain('setup'); // security subcommand
    expect(out).toContain('teardown'); // security subcommand
    expect(out).toContain('agnostic');
    expect(out).toContain('agents');
    expect(out).toContain('mcp-server');
  });

  it('should include agents, security, and agnostic completions in fish script', async () => {
    const { stdout, stderr, getStdout } = createStreams();
    await completionCommand.run({ argv: ['fish'], stdout, stderr });
    const out = getStdout();
    expect(out).toContain('security');
    expect(out).toContain('agnostic');
    expect(out).toContain('agents');
    expect(out).toContain('mcp-server');
    expect(out).toContain('tui');
  });
});
