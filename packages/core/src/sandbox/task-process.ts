/**
 * Runs a task in a process of its own and reads its result back.
 *
 * The sandboxes that confine a process differ only in the command they put around the
 * interpreter. Writing the script, the time and output limits, the environment and the
 * reading of the result are the same for all of them and live here.
 */

import { spawn } from 'node:child_process';
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import type { SandboxResult, SandboxViolation } from './types.js';

/** Starts the line that carries the result, so that output of the task itself cannot spoil it. */
const RESULT_MARK = 'SY_TASK_RESULT:';
/** Follows a ReferenceError of the task, whose usual cause is not visible in the message. */
export const OUTER_SCOPE_HINT =
  ' (a sandboxed task runs apart from the gateway: it cannot use variables or imports from around it)';
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const STDERR_TAIL_CHARS = 4000;
const WATCH_INTERVAL_MS = 200;
/** How long the pipes may stay open after the process has ended. */
const PIPE_GRACE_MS = 1000;

export interface TaskProcess {
  /** Name for messages, e.g. "Landlock". */
  technology: string;
  command: string;
  args: string[];
  timeoutMs: number;
  /** Replaces the minimal environment. The task must not be able to read what is in here. */
  env?: NodeJS.ProcessEnv;
  /** Sent to the standard input of the process. */
  input?: string;
  /** The working directory, where a process that crashes may leave a dump of its memory. */
  cwd?: string;
  /** Takes the standard output instead of a pipe, for a program that drops what a pipe refuses. */
  outputFile?: string;
  /** Asked at intervals; a reason ends the task. */
  watch?: (pid: number) => string | null;
  /** Ends and removes what is left when the gateway exits before the task. Must not wait. */
  onGatewayExit?: () => void;
}

/** The result of a task that was not run because its sandbox cannot confine it. */
export function refused<T>(technology: string, reason: string): SandboxResult<T> {
  return {
    success: false,
    error: new Error(`The task was not run: ${technology} cannot confine it here (${reason})`),
    violations: [],
  };
}

/** Marks the result of a task that nothing confined although a sandbox is configured. */
export function unconfined(reason: string): SandboxViolation {
  return {
    type: 'isolation',
    description: `The task ran inside the gateway process without isolation: ${reason}`,
    timestamp: Date.now(),
  };
}

/** Finds a program on the PATH and in the places that a service's PATH often leaves out. */
export function findProgram(name: string, extraDirs: string[] = []): string | null {
  const dirs = [
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean),
    '/usr/local/bin',
    '/usr/bin',
    '/usr/sbin',
    '/sbin',
    ...extraDirs,
  ];
  const candidates = name.includes('/') ? [name] : dirs.map((dir) => path.join(dir, name));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

/** The JavaScript runtime of the gateway, for sandboxes that use the host's file system. */
export function hostInterpreter(): { path: string; env: Record<string, string> } {
  // The released binaries are compiled with Bun and are a plain Bun only when told so.
  return { path: process.execPath, env: process.versions.bun ? { BUN_BE_BUN: '1' } : {} };
}

/** The gateway's environment holds its keys, so a task gets only what a runtime needs. */
export function taskEnvironment(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: '/tmp',
  };
  for (const name of ['TZ', 'LANG', 'LC_ALL']) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return { ...env, ...extra };
}

/** Memory in use by a process and everything it started; 0 on a system without /proc. */
export function treeMemoryMb(root: number): number {
  let kb = 0;
  const pids = [root];
  for (let pid = pids.pop(); pid !== undefined; pid = pids.pop()) {
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf-8');
      kb += Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0);
      for (const thread of readdirSync(`/proc/${pid}/task`)) {
        const children = readFileSync(`/proc/${pid}/task/${thread}/children`, 'utf-8');
        pids.push(...children.split(' ').filter(Boolean).map(Number));
      }
    } catch {
      // it has ended
    }
  }
  return kb / 1024;
}

/** Whether a program started by the gateway can put a memory and a CPU limit on a cgroup. */
export function canUseCgroups(): boolean {
  if (process.getuid?.() !== 0) return false;
  const root = '/sys/fs/cgroup';
  try {
    if (existsSync(`${root}/cgroup.controllers`)) {
      // Version 2. Those programs do the same; the kernel refuses it in a container whose
      // processes are in the topmost group, although the file is writable there.
      writeFileSync(`${root}/cgroup.subtree_control`, '+cpu +memory');
    } else {
      accessSync(root, constants.W_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/** The module that runs the task, a function or the source of one, and prints its result. */
export function buildTaskScript(fn: (() => Promise<unknown>) | string): string {
  return `const report = (outcome) => {
  const json = JSON.stringify(outcome);
  // Exit once it is written: a timer or socket the task left open must not hold the process.
  process.stdout.write('\\n${RESULT_MARK}' + json.length + ':' + json + '\\n', () => process.exit(0));
};
try {
  const fn = (
${fn.toString()}
  );
  report({ success: true, result: await fn() });
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  report({
    success: false,
    error: err instanceof ReferenceError ? message + ${JSON.stringify(OUTER_SCOPE_HINT)} : message,
  });
}
`;
}

interface TaskOutcome {
  success: boolean;
  result?: unknown;
  error?: string;
}

function parseOutcome(stdout: string): TaskOutcome | null {
  const line = stdout
    .split('\n')
    .filter((l) => l.startsWith(RESULT_MARK))
    .pop();
  if (!line) return null;
  // "s", because JSON may hold U+2028, which ends a line for a regular expression
  const [, length, json = ''] =
    /^(\d+):(.*)$/s.exec(line.slice(RESULT_MARK.length).trimEnd()) ?? [];
  // A result that lost a part on its way can still be valid JSON, so its length has to fit
  if (json.length === Number(length)) {
    try {
      return JSON.parse(json) as TaskOutcome;
    } catch {
      // reported below
    }
  }
  return { success: false, error: 'The result of the task arrived damaged' };
}

/** Programs that run now; they must not outlive the gateway, which enforces their time limit. */
const running = new Map<number, TaskProcess>();

function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

function killAll(): void {
  for (const [pid, task] of running) {
    killGroup(pid);
    task.onGatewayExit?.();
  }
}

/** Runs a program that executes the script of `buildTaskScript` and returns what it reports. */
export function runTaskProcess<T>(task: TaskProcess): Promise<SandboxResult<T>> {
  const { technology, timeoutMs } = task;
  const startedAt = Date.now();
  const violations: SandboxViolation[] = [];
  const { outputFile, watch } = task;
  const output = outputFile ? openSync(outputFile, 'w') : null;

  return new Promise<SandboxResult<T>>((resolve) => {
    // A process group of its own, so that the time limit reaches the children of the task too
    const child = spawn(task.command, task.args, {
      detached: true,
      cwd: task.cwd,
      env: task.env ?? taskEnvironment(),
      stdio: ['pipe', output ?? 'pipe', 'pipe'],
    });

    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let ended: string | null = null;
    let startError: Error | null = null;
    let code: number | string | null = null;

    const end = (reason: string, violation: string) => {
      if (ended) return;
      ended = reason;
      violations.push({ type: 'resource', description: violation, timestamp: Date.now() });
      if (child.pid) killGroup(child.pid);
    };

    const timer = setTimeout(() => {
      end(`${technology} execution timed out after ${timeoutMs}ms`, 'Execution timeout');
    }, timeoutMs);
    const checkSize = (bytes: number) => {
      if (bytes <= MAX_OUTPUT_BYTES) return;
      const reason = `more than ${MAX_OUTPUT_BYTES / 1024 / 1024} MB of output`;
      end(`${technology} task was ended: ${reason}`, reason);
    };
    const watcher = setInterval(() => {
      if (outputFile) checkSize(statSync(outputFile).size);
      const reason = child.pid ? watch?.(child.pid) : null;
      if (reason) end(`${technology} task was ended: ${reason}`, reason);
    }, WATCH_INTERVAL_MS);

    if (child.pid) {
      if (running.size === 0) process.once('exit', killAll);
      running.set(child.pid, task);
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_OUTPUT_BYTES) chunks.push(chunk);
      checkSize(size);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL_CHARS);
    });
    child.stdin?.on('error', () => {
      // The program ended without reading its input; its exit says why
    });
    child.stdin?.end(task.input ?? '');

    child.on('exit', (exitCode, signal) => {
      code = exitCode ?? signal;
      // What the task started must not run on after it
      if (child.pid) killGroup(child.pid);
      setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, PIPE_GRACE_MS).unref();
    });
    const finish = () => {
      clearTimeout(timer);
      clearInterval(watcher);
      if (child.pid) {
        running.delete(child.pid);
        if (running.size === 0) process.off('exit', killAll);
      }

      if (/DENIED|violation/.test(stderr)) {
        violations.push({ type: 'syscall', description: stderr.trim(), timestamp: Date.now() });
      }
      const resourceUsage = { memoryPeakMb: 0, cpuTimeMs: Date.now() - startedAt };
      const fail = (message: string) => {
        resolve({ success: false, error: new Error(message), resourceUsage, violations });
      };

      if (startError) {
        fail(`${technology} could not be started: ${startError.message}`);
        return;
      }
      if (ended) {
        fail(ended);
        return;
      }
      const stdout = (outputFile ? readFileSync(outputFile) : Buffer.concat(chunks)).toString();
      const outcome = parseOutcome(stdout);
      if (!outcome) {
        // A virtual machine has one console for both kinds of output
        const said = stderr.trim() || stdout.trim().slice(-STDERR_TAIL_CHARS) || 'no output';
        fail(`${technology} task ended without a result (exit ${code}): ${said}`);
      } else if (outcome.success) {
        resolve({ success: true, result: outcome.result as T, resourceUsage, violations });
      } else {
        fail(outcome.error ?? `Task failed in ${technology}`);
      }
    };
    child.on('close', finish);
    child.on('error', (err) => {
      if (child.pid) return;
      startError = err;
      finish();
    });
  }).finally(() => {
    if (output !== null) closeSync(output);
  });
}
