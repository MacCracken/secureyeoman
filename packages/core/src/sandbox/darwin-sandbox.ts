/**
 * DarwinSandbox — macOS sandbox using sandbox-exec(1).
 *
 * Generates a Scheme-based .sb profile from SandboxOptions and runs the task in a process of
 * its own under `sandbox-exec -p <profile>`. A task is refused where sandbox-exec is missing.
 *
 * The profile covers files and the network. macOS offers no limit for the memory or the CPU of
 * a process here, and the one for the size of a file is not set, so those options have no effect.
 */

import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildTaskScript,
  findProgram,
  hostInterpreter,
  refused,
  runTaskProcess,
  taskEnvironment,
} from './task-process.js';
import type { Sandbox, SandboxCapabilities, SandboxOptions, SandboxResult } from './types.js';

/** A path as a string of the profile language. The profile works on paths without symlinks. */
function quoted(p: string): string {
  const resolved = path.resolve(p);
  const real = existsSync(resolved) ? realpathSync(resolved) : resolved;
  return `"${real.replace(/["\\]/g, '\\$&')}"`;
}

export class DarwinSandbox implements Sandbox {
  isAvailable(): boolean {
    return process.platform === 'darwin' && findProgram('sandbox-exec') !== null;
  }

  getCapabilities(): SandboxCapabilities {
    return {
      landlock: false,
      seccomp: false,
      namespaces: false,
      rlimits: false,
      platform: 'darwin',
    };
  }

  /**
   * Generate a sandbox-exec .sb profile from the given options.
   *
   * The profile uses a deny-default policy and selectively allows:
   *  - Reading from specified paths and essential system paths
   *  - Writing to specified paths
   *  - Executing from specified paths and /usr/bin, /usr/lib
   *  - Network access (if enabled)
   */
  generateProfile(opts?: SandboxOptions): string {
    const lines: string[] = ['(version 1)', '(deny default)'];

    // Always allow essential system paths for Node.js to function
    const systemReadPaths = [
      '/usr',
      '/System',
      '/Library',
      '/private/var/db',
      '/dev/null',
      '/dev/urandom',
      '/dev/random',
      '/etc',
    ];

    // Always allow process operations needed by Node.js
    lines.push('(allow process-exec)');
    lines.push('(allow process-fork)');
    lines.push('(allow sysctl-read)');
    lines.push('(allow mach-lookup)');
    lines.push('(allow signal (target self))');
    // Names and dates, not contents: the interpreter looks up every directory above the script
    lines.push('(allow file-read-metadata)');

    // System read access
    for (const p of systemReadPaths) {
      lines.push(`(allow file-read* (subpath "${p}"))`);
    }

    // User-specified filesystem access
    if (opts?.filesystem) {
      for (const p of opts.filesystem.readPaths) {
        lines.push(`(allow file-read* (subpath ${quoted(p)}))`);
      }
      for (const p of opts.filesystem.writePaths) {
        lines.push(`(allow file-read* (subpath ${quoted(p)}))`);
        lines.push(`(allow file-write* (subpath ${quoted(p)}))`);
      }
      for (const p of opts.filesystem.execPaths) {
        lines.push(`(allow file-read* (subpath ${quoted(p)}))`);
      }
    }

    // Network access
    if (opts?.network?.allowed !== false) {
      lines.push('(allow network*)');
    }

    return lines.join('\n');
  }

  async run<T>(fn: () => Promise<T>, opts?: SandboxOptions): Promise<SandboxResult<T>> {
    if (!this.isAvailable()) return refused('sandbox-exec', 'it is a program of macOS');

    const taskDir = mkdtempSync(path.join(os.tmpdir(), 'sy-darwin-'));
    const cleanUp = () => {
      rmSync(taskDir, { recursive: true, force: true });
    };
    try {
      const scriptPath = path.join(taskDir, 'task.mjs');
      writeFileSync(scriptPath, buildTaskScript(fn));
      const interpreter = hostInterpreter();
      const profile = [
        this.generateProfile(opts),
        `(allow file-read* (subpath ${quoted(taskDir)}))`,
        `(allow file-read* (literal ${quoted(interpreter.path)}))`,
      ].join('\n');

      return await runTaskProcess<T>({
        technology: 'sandbox-exec',
        command: findProgram('sandbox-exec')!,
        args: ['-p', profile, interpreter.path, scriptPath],
        timeoutMs: opts?.timeoutMs ?? 30000,
        env: taskEnvironment(interpreter.env),
        onGatewayExit: cleanUp,
      });
    } finally {
      cleanUp();
    }
  }
}
