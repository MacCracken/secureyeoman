import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The answer of the kernel to a change of the cgroups of this host; null for the real one. */
const cgroups = vi.hoisted(() => ({ write: null as (() => void) | null }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const isCgroup = (file: unknown) => String(file).startsWith('/sys/fs/cgroup');
  return {
    ...actual,
    existsSync: (file: string) => (isCgroup(file) ? true : actual.existsSync(file)),
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (isCgroup(args[0])) cgroups.write?.();
      else actual.writeFileSync(...args);
    },
  };
});

import {
  buildTaskScript,
  canUseCgroups,
  findProgram,
  refused,
  runTaskProcess,
  type TaskProcess,
} from './task-process.js';

/** Runs a task, given as source, with nothing around the interpreter. */
const run = (source: string, opts: Partial<TaskProcess> = {}) =>
  runTaskProcess<any>({
    technology: 'Test',
    command: process.execPath,
    args: ['--input-type=module', '-'],
    input: buildTaskScript(source),
    timeoutMs: 20000,
    ...opts,
  });

/** Runs a program that is not a task script. */
const runCode = (code: string) =>
  runTaskProcess<any>({
    technology: 'Test',
    command: process.execPath,
    args: ['-e', code],
    timeoutMs: 20000,
  });

describe('runTaskProcess', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'sy-task-test-'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns what the task returns, although the task prints and leaves a timer open', async () => {
    const result = await run(`async () => {
      console.log('{"success":true,"result":"printed"}');
      console.log('SY_TASK_RESULT:2:{}');
      setInterval(() => {}, 1000);
      return { text: 'a\\nb\\u2028c', list: [1, 2] };
    }`);
    expect(result.error).toBeUndefined();
    expect(result.result).toEqual({ text: 'a\nb\u2028c', list: [1, 2] });
    expect(result.violations).toEqual([]);
  });

  it('reports an error of the task', async () => {
    const result = await run(`async () => { throw new Error('boom') }`);
    expect(result.success).toBe(false);
    expect(result.error?.message).toBe('boom');
  });

  it('explains why a task cannot use what is around it', async () => {
    const result = await run('() => handler.execute(input)');
    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(/^handler is not defined .*runs apart from the gateway/);
  });

  it('keeps the environment of the gateway from the task', async () => {
    vi.stubEnv('SECUREYEOMAN_TEST_SECRET', 'do-not-tell');
    const result = await run('async () => process.env');
    expect(result.result).toHaveProperty('PATH');
    expect(JSON.stringify(result.result)).not.toContain('do-not-tell');
  });

  it('ends the task and its children when the time is up', async () => {
    const file = path.join(dir, 'late');
    const child = `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(file)}, ''), 1500)`;
    const result = await run(
      `async () => {
        const { spawn } = await import('node:child_process');
        spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'inherit' });
        for (;;);
      }`,
      { timeoutMs: 700 }
    );
    expect(result.success).toBe(false);
    expect(result.error?.message).toBe('Test execution timed out after 700ms');
    expect(result.violations).toMatchObject([{ type: 'resource' }]);
    await new Promise((resolve) => setTimeout(resolve, 1800));
    expect(existsSync(file)).toBe(false);
  });

  it('ends a task that floods its output', async () => {
    const result = await run(`async () => {
      for (;;) {
        if (!process.stdout.write('x'.repeat(1e6))) {
          await new Promise((resolve) => process.stdout.once('drain', resolve));
        }
      }
    }`);
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('more than 10 MB of output');
  });

  it('ends a task when the sandbox finds a reason', async () => {
    const result = await run('async () => new Promise(() => setInterval(() => {}, 1000))', {
      watch: () => 'too much of something',
    });
    expect(result.success).toBe(false);
    expect(result.error?.message).toBe('Test task was ended: too much of something');
  });

  it('ends the task, and what the sandbox started for it, when the gateway exits', async () => {
    const others = process.listeners('exit');
    const onGatewayExit = vi.fn();
    const result = run('async () => { for (;;); }', { onGatewayExit });
    const [atExit] = process.listeners('exit').filter((listener) => !others.includes(listener));
    atExit!.call(process, 0);
    expect((await result).success).toBe(false);
    expect(onGatewayExit).toHaveBeenCalledOnce();
    expect(process.listeners('exit')).toEqual(others);
  });

  it('does not take a result that lost a part on its way', async () => {
    const result = await runCode(
      `console.log('SY_TASK_RESULT:40:' + JSON.stringify({ success: true, result: 'yyyy' }))`
    );
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('damaged');
  });

  it('says what a program printed that ended without a result', async () => {
    const result = await runCode(`console.error('no such image'); process.exit(3)`);
    expect(result.success).toBe(false);
    expect(result.error?.message).toBe('Test task ended without a result (exit 3): no such image');
  });

  it('reports a program that cannot be started', async () => {
    const result = await runTaskProcess({
      technology: 'Test',
      command: path.join(dir, 'missing'),
      args: [],
      timeoutMs: 5000,
    });
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('Test could not be started');
  });
});

describe('findProgram', () => {
  it('finds a program by name and by path, and nothing else', () => {
    expect(findProgram('sh')).toMatch(/\/sh$/);
    expect(findProgram(process.execPath)).toBe(process.execPath);
    expect(findProgram('no-such-program')).toBeNull();
    expect(findProgram('/no/such/program')).toBeNull();
  });
});

describe('canUseCgroups', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('needs root and a kernel that takes the limits', () => {
    const getuid = vi.spyOn(process, 'getuid').mockReturnValue(1000);
    expect(canUseCgroups()).toBe(false);
    getuid.mockReturnValue(0);
    expect(canUseCgroups()).toBe(true);
    // A container whose processes are in its topmost group
    cgroups.write = () => {
      throw new Error('EBUSY: resource busy or locked, write');
    };
    expect(canUseCgroups()).toBe(false);
    cgroups.write = null;
  });
});

describe('refused', () => {
  it('is a failure that names the reason', () => {
    const result = refused('Firecracker', 'missing: firecracker binary');
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('was not run');
    expect(result.error?.message).toContain('missing: firecracker binary');
  });
});
