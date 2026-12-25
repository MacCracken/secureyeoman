/**
 * LinuxSandbox — runs a task under Landlock, or in the gateway process with path checks only.
 *
 * With `enforceLandlock` the task runs in a process of its own that the kernel confines to the
 * allowed paths: `setpriv` (util-linux 2.41 or later) sets up Landlock before it starts the
 * interpreter. A host without that support refuses the task.
 *
 * What Landlock does not cover, a system call filter refuses: the network when the task must not
 * have it, Unix sockets, permissions of files and signals (see task-seccomp.ts).
 *
 * Without `enforceLandlock` nothing confines the task. It runs in the gateway process, the
 * limits are only checked, and the result says so.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getLogger, createNoopLogger, type SecureLogger } from '../logging/logger.js';
import {
  buildTaskScript,
  findProgram,
  hostInterpreter,
  refused,
  runTaskProcess,
  taskEnvironment,
  treeMemoryMb,
  unconfined,
} from './task-process.js';
import { buildTaskFilter } from './task-seccomp.js';
import type {
  Sandbox,
  SandboxCapabilities,
  SandboxOptions,
  SandboxResult,
  SandboxViolation,
} from './types.js';

export interface LinuxSandboxOptions {
  /** Confine tasks with Landlock, and refuse them where that is not possible. */
  enforceLandlock?: boolean;
}

const LANDLOCK = ['--no-new-privs', '--landlock-access', 'fs'];
/** Landlock leaves root its capabilities, for example to load a module into the kernel. */
const NO_CAPABILITIES = ['--bounding-set=-all', '--inh-caps=-all'];
const NAMESPACES = ['--user', '--map-current-user', '--pid', '--fork', '--kill-child'];

/** What the interpreter itself needs. /proc is left out: it shows the environment of others. */
const RUNTIME_DIRS = ['/lib', '/lib64', '/usr/lib', '/usr/lib64'];
const RUNTIME_FILES = [
  '/etc/ld.so.cache',
  '/etc/ssl/openssl.cnf',
  '/etc/localtime',
  '/dev/urandom',
];
const NETWORK_FILES = ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf'];

const READ = ['read-file', 'read-dir'];
const EXECUTE = [...READ, 'execute'];
const WRITE = [
  ...READ,
  'write-file',
  'truncate',
  'make-reg',
  'make-dir',
  'make-sym',
  'remove-file',
  'remove-dir',
  'refer',
];
/** The kernel refuses a rule that gives a file one of the rights of a directory. */
const FILE_RIGHTS = ['read-file', 'write-file', 'execute', 'truncate'];

function rule(target: string, rights: string[]): string[] {
  const applicable = statSync(target).isDirectory()
    ? rights
    : rights.filter((right) => FILE_RIGHTS.includes(right));
  return ['--landlock-rule', `path-beneath:${applicable.join(',')}:${target}`];
}

function works(program: string | null, args: string[]): boolean {
  if (!program) return false;
  try {
    execFileSync(program, args, { stdio: 'pipe', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export class LinuxSandbox implements Sandbox {
  private capabilities: SandboxCapabilities | null = null;
  private logger: SecureLogger | null = null;
  private readonly enforceLandlock: boolean;

  constructor(opts?: LinuxSandboxOptions) {
    this.enforceLandlock = opts?.enforceLandlock ?? false;
  }

  private getLogger(): SecureLogger {
    if (!this.logger) {
      try {
        this.logger = getLogger().child({ component: 'LinuxSandbox' });
      } catch {
        return createNoopLogger();
      }
    }
    return this.logger;
  }

  async run<T>(fn: () => Promise<T>, opts?: SandboxOptions): Promise<SandboxResult<T>> {
    return this.enforceLandlock ? this.runWithLandlock(fn, opts) : this.runV1(fn, opts);
  }

  private async runWithLandlock<T>(
    fn: () => Promise<T>,
    opts?: SandboxOptions
  ): Promise<SandboxResult<T>> {
    const caps = this.getCapabilities();
    const filter = buildTaskFilter({
      network: opts?.network?.allowed !== false,
      ownProcesses: caps.namespaces,
    });
    if (!caps.landlock || !filter) {
      return refused(
        'Landlock',
        'it needs Linux 6.2 or later on x64 or arm64, and setpriv of util-linux 2.41 or later'
      );
    }

    const taskDir = mkdtempSync(path.join(os.tmpdir(), 'sy-landlock-'));
    const cleanUp = () => {
      rmSync(taskDir, { recursive: true, force: true });
    };
    try {
      const scriptPath = path.join(taskDir, 'task.mjs');
      writeFileSync(scriptPath, buildTaskScript(fn));
      const filterPath = path.join(taskDir, 'filter');
      writeFileSync(filterPath, filter);
      const interpreter = hostInterpreter();
      const setpriv = findProgram('setpriv')!;
      const { maxFileSizeMb, maxMemoryMb } = opts?.resources ?? {};

      const args = [
        // The outermost program, because the signal goes to a child of the gateway only
        ...['--pdeathsig', 'KILL', '--'],
        // Without a process namespace the filter keeps the task from signals and new groups
        ...(caps.namespaces ? [findProgram('unshare')!, ...NAMESPACES, '--'] : []),
        ...(maxFileSizeMb
          ? [
              findProgram('prlimit') ?? 'prlimit',
              `--fsize=${Math.floor(maxFileSizeMb * 1024 * 1024)}`,
              '--',
            ]
          : []),
        ...[setpriv, ...LANDLOCK, ...this.landlockRules(taskDir, interpreter.path, opts)],
        ...(process.getuid?.() === 0 ? NO_CAPABILITIES : []),
        ...['--seccomp-filter', filterPath, '--', interpreter.path, scriptPath],
      ];

      return await runTaskProcess<T>({
        technology: 'Landlock',
        command: setpriv,
        args,
        timeoutMs: opts?.timeoutMs ?? 30000,
        env: taskEnvironment(interpreter.env),
        watch: (pid) =>
          maxMemoryMb && treeMemoryMb(pid) > maxMemoryMb
            ? `it used more than ${maxMemoryMb} MB of memory`
            : null,
        onGatewayExit: cleanUp,
      });
    } finally {
      cleanUp();
    }
  }

  private landlockRules(taskDir: string, interpreter: string, opts?: SandboxOptions): string[] {
    const system = [...RUNTIME_FILES, ...(opts?.network?.allowed === false ? [] : NETWORK_FILES)];
    const wanted: [string[], string[]][] = [
      [[taskDir, ...system], READ],
      [['/dev/null'], [...READ, 'write-file']],
      [[...RUNTIME_DIRS, interpreter], EXECUTE],
      [opts?.filesystem?.readPaths ?? [], READ],
      [opts?.filesystem?.writePaths ?? [], WRITE],
      [opts?.filesystem?.execPaths ?? [], EXECUTE],
    ];
    return wanted.flatMap(([paths, rights]) =>
      paths
        .map((p) => path.resolve(p))
        // There is nothing to allow at a path that does not exist, and setpriv would stop there
        .filter((p) => existsSync(p))
        .flatMap((p) => rule(p, rights))
    );
  }

  private async runV1<T>(fn: () => Promise<T>, opts?: SandboxOptions): Promise<SandboxResult<T>> {
    const violations: SandboxViolation[] = [];
    const startTime = Date.now();
    const memBefore = process.memoryUsage().heapUsed;

    // Pre-execution: validate filesystem options are sane
    if (opts?.filesystem) {
      this.validatePathConfig(opts.filesystem, violations);
    }

    // Track resource limits
    const resourceLimits = opts?.resources;
    let memoryCheckInterval: NodeJS.Timeout | null = null;
    let peakMemoryBytes = memBefore;

    if (resourceLimits?.maxMemoryMb) {
      memoryCheckInterval = setInterval(() => {
        const current = process.memoryUsage().heapUsed;
        if (current > peakMemoryBytes) {
          peakMemoryBytes = current;
        }
        const currentMb = current / 1024 / 1024;
        if (resourceLimits.maxMemoryMb && currentMb > resourceLimits.maxMemoryMb) {
          violations.push({
            type: 'resource',
            description: `Memory usage ${currentMb.toFixed(1)}MB exceeds limit ${String(resourceLimits.maxMemoryMb)}MB`,
            timestamp: Date.now(),
          });
        }
      }, 100);
      memoryCheckInterval.unref();
    }

    try {
      const result = await fn();
      const endTime = Date.now();
      const cpuTimeMs = endTime - startTime;

      // Check CPU time limit
      if (resourceLimits?.maxCpuPercent && opts?.timeoutMs) {
        const maxCpuMs = opts.timeoutMs * (resourceLimits.maxCpuPercent / 100);
        if (cpuTimeMs > maxCpuMs) {
          violations.push({
            type: 'resource',
            description: `CPU time ${String(cpuTimeMs)}ms exceeds ${String(resourceLimits.maxCpuPercent)}% of timeout (${String(maxCpuMs)}ms)`,
            timestamp: Date.now(),
          });
        }
      }

      const memAfter = process.memoryUsage().heapUsed;
      if (memAfter > peakMemoryBytes) {
        peakMemoryBytes = memAfter;
      }
      violations.push(unconfined('Landlock is not used'));

      if (violations.length > 0) {
        this.getLogger().warn(
          {
            violationCount: violations.length,
            violations: violations.map((v) => v.description),
          },
          'Sandbox violations detected during execution'
        );
      }

      return {
        success: true,
        result,
        resourceUsage: {
          memoryPeakMb: peakMemoryBytes / 1024 / 1024,
          cpuTimeMs,
        },
        violations,
      };
    } catch (error) {
      const endTime = Date.now();
      const memAfter = process.memoryUsage().heapUsed;
      if (memAfter > peakMemoryBytes) {
        peakMemoryBytes = memAfter;
      }

      return {
        success: false,
        error: error instanceof Error ? error : new Error(String(error)),
        resourceUsage: {
          memoryPeakMb: peakMemoryBytes / 1024 / 1024,
          cpuTimeMs: endTime - startTime,
        },
        violations,
      };
    } finally {
      if (memoryCheckInterval) {
        clearInterval(memoryCheckInterval);
      }
    }
  }

  getCapabilities(): SandboxCapabilities {
    if (!this.capabilities) {
      this.capabilities = this.detectCapabilities();
    }
    return this.capabilities;
  }

  isAvailable(): boolean {
    if (process.platform !== 'linux') return false;
    return !this.enforceLandlock || this.getCapabilities().landlock;
  }

  /**
   * Check whether a given path is allowed under the provided sandbox options.
   * Returns a violation if the path is not covered by any allowlist entry.
   */
  validatePath(
    filePath: string,
    mode: 'read' | 'write' | 'exec',
    opts: NonNullable<SandboxOptions['filesystem']>
  ): SandboxViolation | null {
    const resolved = path.resolve(filePath);
    const allowedPaths =
      mode === 'read' ? opts.readPaths : mode === 'write' ? opts.writePaths : opts.execPaths;

    for (const allowed of allowedPaths) {
      const resolvedAllowed = path.resolve(allowed);
      if (resolved === resolvedAllowed || resolved.startsWith(resolvedAllowed + path.sep)) {
        return null;
      }
    }

    return {
      type: 'filesystem',
      description: `${mode} access to "${resolved}" is not in the allowlist`,
      path: resolved,
      timestamp: Date.now(),
    };
  }

  private validatePathConfig(
    fs: NonNullable<SandboxOptions['filesystem']>,
    violations: SandboxViolation[]
  ): void {
    // Check for path traversal in configured paths
    const allPaths = [...fs.readPaths, ...fs.writePaths, ...fs.execPaths];
    for (const p of allPaths) {
      if (p.includes('..') || p.includes('\0')) {
        violations.push({
          type: 'filesystem',
          description: `Suspicious path in sandbox config: "${p}"`,
          path: p,
          timestamp: Date.now(),
        });
      }
    }
  }

  /** Tries out what the kernel and the installed programs support instead of guessing. */
  private detectCapabilities(): SandboxCapabilities {
    const setpriv = findProgram('setpriv');
    return {
      landlock: !!setpriv && this.confines(setpriv),
      seccomp: false,
      namespaces: !!setpriv && works(findProgram('unshare'), [...NAMESPACES, '--', setpriv, '-V']),
      // rlimits are always available on Linux
      rlimits: true,
      platform: 'linux',
    };
  }

  private confines(setpriv: string): boolean {
    const filter = buildTaskFilter({ network: false, ownProcesses: false });
    if (!filter) return false;
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sy-landlock-'));
    try {
      const filterPath = path.join(dir, 'filter');
      writeFileSync(filterPath, filter);
      const flags = [...LANDLOCK, ...rule('/', EXECUTE), '--seccomp-filter', filterPath];
      return works(setpriv, [...flags, '--', setpriv, '--version']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
