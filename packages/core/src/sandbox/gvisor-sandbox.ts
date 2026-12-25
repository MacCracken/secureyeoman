/**
 * GVisorSandbox — runs a task in a gVisor (`runsc`) container.
 *
 * gVisor answers the system calls of the task with a kernel of its own in user space, so the
 * task does not reach the kernel of the host. The container has the interpreter of the gateway,
 * the system libraries and the paths of the options, and nothing else of the host.
 *
 * Linux only. Without root, or where the cgroups are out of reach, as in most containers, runsc
 * cannot limit the memory. A task is refused when runsc is missing; it never runs without gVisor
 * instead.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  buildTaskScript,
  canUseCgroups,
  findProgram,
  hostInterpreter,
  refused,
  runTaskProcess,
  taskEnvironment,
} from './task-process.js';
import type { Sandbox, SandboxCapabilities, SandboxOptions, SandboxResult } from './types.js';

export interface GVisorSandboxOptions {
  /** Path to runsc binary. Default: auto-detect from PATH. */
  runscPath?: string;
  /** gVisor platform. Default: the default of the installed runsc. */
  platform?: 'systrap' | 'ptrace' | 'kvm';
  /** Set to false to keep every task off the network, whatever its options say. */
  networkEnabled?: boolean;
}

const LIBRARY_DIRS = ['/lib', '/lib64', '/usr/lib', '/usr/lib64'];
const NETWORK_FILES = ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf'];

export class GVisorSandbox implements Sandbox {
  private readonly opts: GVisorSandboxOptions;

  constructor(opts?: GVisorSandboxOptions) {
    this.opts = opts ?? {};
  }

  private findRunsc(): string | null {
    return findProgram(this.opts.runscPath ?? 'runsc');
  }

  isAvailable(): boolean {
    return process.platform === 'linux' && this.findRunsc() !== null;
  }

  getCapabilities(): SandboxCapabilities {
    return {
      landlock: false,
      seccomp: false,
      namespaces: true,
      rlimits: true,
      platform: process.platform === 'linux' ? 'linux' : 'other',
      gvisor: this.isAvailable(),
    } as SandboxCapabilities & { gvisor: boolean };
  }

  async run<T>(fn: () => Promise<T>, opts?: SandboxOptions): Promise<SandboxResult<T>> {
    const runsc = this.findRunsc();
    if (process.platform !== 'linux' || !runsc) return refused('gVisor', 'runsc is not installed');

    const bundle = mkdtempSync(path.join(os.tmpdir(), 'sy-gvisor-'));
    const containerId = path.basename(bundle);
    const network = this.opts.networkEnabled !== false && opts?.network?.allowed === true;
    const globalArgs = [
      // root uses the state directory of runsc, others cannot write there
      ...(process.getuid?.() === 0 ? [] : ['--rootless', `--root=${path.join(bundle, 'state')}`]),
      ...(this.opts.platform ? [`--platform=${this.opts.platform}`] : []),
      `--network=${network ? 'host' : 'none'}`,
      ...(canUseCgroups() ? [] : ['--ignore-cgroups']),
    ];

    const cleanUp = () => {
      try {
        // Also ends a container that ran into its time limit: it is not a child of `runsc run`
        execFileSync(runsc, [...globalArgs, 'delete', '--force', containerId], {
          stdio: 'pipe',
          timeout: 10000,
        });
      } catch {
        // The container was never created
      }
      rmSync(bundle, { recursive: true, force: true });
    };

    try {
      mkdirSync(path.join(bundle, 'rootfs'));
      writeFileSync(path.join(bundle, 'rootfs', 'task.mjs'), buildTaskScript(fn));
      writeFileSync(
        path.join(bundle, 'config.json'),
        JSON.stringify(this.buildOCIConfig(containerId, network, opts))
      );
      return await runTaskProcess<T>({
        technology: 'gVisor',
        command: runsc,
        args: [...globalArgs, 'run', '--bundle', bundle, containerId],
        timeoutMs: opts?.timeoutMs ?? 30000,
        onGatewayExit: cleanUp,
      });
    } finally {
      cleanUp();
    }
  }

  /**
   * Build a minimal OCI runtime config for the task.
   */
  private buildOCIConfig(
    containerId: string,
    network: boolean,
    opts?: SandboxOptions
  ): Record<string, unknown> {
    const { readPaths = [], writePaths = [], execPaths = [] } = opts?.filesystem ?? {};
    const interpreter = hostInterpreter();
    const memoryBytes = (opts?.resources?.maxMemoryMb ?? 512) * 1024 * 1024;
    const fileBytes = Math.floor((opts?.resources?.maxFileSizeMb ?? 0) * 1024 * 1024);
    const bind = (source: string, mode: 'ro' | 'rw', destination = source) => ({
      destination,
      type: 'bind',
      source,
      options: ['rbind', mode],
    });
    // runsc refuses to start when the source of a mount does not exist
    const present = (paths: string[]) => paths.map((p) => path.resolve(p)).filter(existsSync);

    return {
      ociVersion: '1.0.2',
      process: {
        terminal: false,
        // Outside the container this is the user of the gateway: root in here owns the files
        // of that user and has no capabilities
        user: { uid: 0, gid: 0 },
        args: ['/usr/local/bin/node', '/task.mjs'],
        env: Object.entries(taskEnvironment(interpreter.env)).map(([k, v]) => `${k}=${v}`),
        cwd: '/',
        noNewPrivileges: true,
        rlimits: [
          { type: 'RLIMIT_NOFILE', hard: 256, soft: 256 },
          ...(fileBytes ? [{ type: 'RLIMIT_FSIZE', hard: fileBytes, soft: fileBytes }] : []),
        ],
      },
      root: { path: 'rootfs', readonly: true },
      hostname: 'sandbox',
      mounts: [
        { destination: '/proc', type: 'proc', source: 'proc' },
        {
          destination: '/tmp',
          type: 'tmpfs',
          source: 'tmpfs',
          options: ['nosuid', 'nodev', 'size=64m'],
        },
        ...present(LIBRARY_DIRS).map((p) => bind(p, 'ro')),
        ...present([...readPaths, ...execPaths]).map((p) => bind(p, 'ro')),
        ...present(writePaths).map((p) => bind(p, 'rw')),
        ...(network ? present(NETWORK_FILES).map((p) => bind(p, 'ro')) : []),
        bind(interpreter.path, 'ro', '/usr/local/bin/node'),
      ],
      linux: {
        // Without a path runsc creates no cgroup, and the limits below have no effect
        cgroupsPath: `/secureyeoman/${containerId}`,
        namespaces: [
          { type: 'pid' },
          { type: 'ipc' },
          { type: 'uts' },
          { type: 'mount' },
          ...(network ? [] : [{ type: 'network' }]),
        ],
        resources: {
          // "swap" is the sum of both: the same value keeps the task from swapping instead
          memory: { limit: memoryBytes, swap: memoryBytes },
          cpu: opts?.resources?.maxCpuPercent
            ? { quota: opts.resources.maxCpuPercent * 1000, period: 100000 }
            : undefined,
        },
      },
    };
  }
}
