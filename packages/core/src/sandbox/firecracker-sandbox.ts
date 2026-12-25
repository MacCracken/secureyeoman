/**
 * FirecrackerSandbox — runs a task in a Firecracker microVM (KVM hardware isolation).
 *
 * The VM boots the image of scripts/build-firecracker-rootfs.sh, whose init mounts the second
 * drive, runs /task.mjs from it and ends the VM. The result comes back over the serial console,
 * which Firecracker connects to its standard output. That console is slow, about 25 KB/s, so a
 * task should not return large data.
 *
 * A task is refused when the VM cannot be started; it never runs on the host instead.
 */

import { execFileSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { getLogger, createNoopLogger, type SecureLogger } from '../logging/logger.js';
import { errorToString } from '../utils/errors.js';
import {
  buildTaskScript,
  canUseCgroups,
  findProgram,
  refused,
  runTaskProcess,
} from './task-process.js';
import type { Sandbox, SandboxCapabilities, SandboxOptions, SandboxResult } from './types.js';

export interface FirecrackerSandboxOptions {
  /** Path to firecracker binary. Default: auto-detect from PATH. */
  firecrackerPath?: string;
  /** Path to jailer binary. Default: auto-detect from PATH. */
  jailerPath?: string;
  /** Path to uncompressed Linux kernel (vmlinux). Required for execution. */
  kernelPath?: string;
  /** Path to root filesystem image (ext4). Required for execution. */
  rootfsPath?: string;
  /** Guest memory size in MB. Default: 128. */
  memorySizeMb?: number;
  /** Number of virtual CPUs. Default: 1. */
  vcpuCount?: number;
  /**
   * Start the VM through the jailer (cgroup + chroot + unprivileged user). The jailer needs
   * root, so the default is to use it when it is installed and the gateway runs as root.
   * With `true` a task is refused where the jailer cannot be used.
   */
  useJailer?: boolean;
  /**
   * Attach the TAP device "tap0" of the host to the VM. The operator creates the device and
   * uses a guest image that configures eth0; the image of the build script does not.
   */
  enableNetwork?: boolean;
  /** Jailer cgroup version. Default: auto-detect (2 if /sys/fs/cgroup/cgroup.controllers exists). */
  cgroupVersion?: 1 | 2;
  /** Seccomp filter for Firecracker itself. Default: the one built into Firecracker. */
  seccompFilterPath?: string;
}

const INSTALL_DIRS = ['/opt/firecracker'];
/** The user of a jailed VM ("nobody"). */
const JAIL_UID = 65534;
/** What Firecracker itself needs beside the memory of the guest. */
const VMM_OVERHEAD_MB = 64;

export class FirecrackerSandbox implements Sandbox {
  private logger: SecureLogger | null = null;
  private missing: string[] | null = null;
  private readonly opts: FirecrackerSandboxOptions;

  constructor(opts?: FirecrackerSandboxOptions) {
    this.opts = opts ?? {};
  }

  private getLogger(): SecureLogger {
    if (!this.logger) {
      try {
        this.logger = getLogger().child({ component: 'FirecrackerSandbox' });
      } catch {
        return createNoopLogger();
      }
    }
    return this.logger;
  }

  private findFirecracker(): string | null {
    return findProgram(this.opts.firecrackerPath ?? 'firecracker', INSTALL_DIRS);
  }

  /** The jailer to start the VM with, or null to start Firecracker directly. */
  private findJailer(): string | null {
    if (this.opts.useJailer === false || process.getuid?.() !== 0) return null;
    return findProgram(this.opts.jailerPath ?? 'jailer', INSTALL_DIRS);
  }

  /** What this host lacks to start a VM; empty when it can. */
  missingPrerequisites(): string[] {
    if (this.missing) return this.missing;
    if (process.platform !== 'linux') return (this.missing = ['Linux OS']);

    const { kernelPath, rootfsPath } = this.opts;
    const missing: string[] = [];
    try {
      accessSync('/dev/kvm', constants.R_OK | constants.W_OK);
    } catch {
      missing.push('read and write access to /dev/kvm');
    }
    if (!this.findFirecracker()) missing.push('firecracker binary');
    if (!findProgram('mkfs.ext4')) missing.push('mkfs.ext4 (package e2fsprogs)');
    if (!kernelPath || !existsSync(kernelPath)) missing.push('guest kernel (kernelPath)');
    if (!rootfsPath || !existsSync(rootfsPath)) missing.push('guest image (rootfsPath)');
    if (this.opts.useJailer === true && !this.findJailer()) {
      missing.push('jailer binary and a gateway that runs as root (useJailer)');
    }
    return (this.missing = missing);
  }

  isAvailable(): boolean {
    return this.missingPrerequisites().length === 0;
  }

  getCapabilities(): SandboxCapabilities {
    return {
      landlock: false,
      seccomp: false,
      namespaces: true,
      rlimits: true,
      platform: process.platform === 'linux' ? 'linux' : 'other',
      firecracker: this.isAvailable(),
    } as SandboxCapabilities & { firecracker: boolean };
  }

  async run<T>(fn: () => Promise<T>, opts?: SandboxOptions): Promise<SandboxResult<T>> {
    const missing = this.missingPrerequisites();
    if (missing.length > 0) return refused('Firecracker', `missing: ${missing.join(', ')}`);

    const { kernelPath = '', rootfsPath = '', seccompFilterPath } = this.opts;
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sy-fc-'));
    const vmId = path.basename(tmpDir).replace(/[^a-zA-Z0-9-]/g, '');

    try {
      const taskDrive = this.buildTaskDrive(tmpDir, buildTaskScript(fn));
      const firecracker = realpathSync(this.findFirecracker()!);
      const jailer = this.findJailer();
      const files = {
        kernel: path.resolve(kernelPath),
        rootfs: path.resolve(rootfsPath),
        task: taskDrive,
        config: path.join(tmpDir, 'vm-config.json'),
        ...(seccompFilterPath ? { seccomp: path.resolve(seccompFilterPath) } : {}),
      };
      let command = firecracker;
      let args: string[] = [];

      if (jailer) {
        // The jailer changes the root directory to this one before it starts Firecracker, so
        // the files have to be in it and are named by their path in there.
        const root = path.join(tmpDir, path.basename(firecracker), vmId, 'root');
        mkdirSync(root, { recursive: true });
        for (const name of ['kernel', 'rootfs', 'task', 'seccomp'] as const) {
          const source = files[name];
          if (!source) continue;
          this.placeFile(source, path.join(root, name));
          files[name] = `/${name}`;
        }
        files.config = '/vm-config.json';
        writeFileSync(path.join(root, files.config), this.buildVmConfig(files, opts));
        command = jailer;
        args = [...this.buildJailerArgs(firecracker, vmId, tmpDir), '--'];
      } else {
        writeFileSync(files.config, this.buildVmConfig(files, opts));
      }

      args.push('--no-api', '--config-file', files.config, '--level', 'Off');
      if (files.seccomp) args.push('--seccomp-filter', files.seccomp);

      return await runTaskProcess<T>({
        technology: 'Firecracker',
        command,
        args,
        timeoutMs: opts?.timeoutMs ?? 30000,
        // Firecracker does not wait for a full pipe but drops the bytes of the console
        outputFile: path.join(tmpDir, 'console'),
        onGatewayExit: () => {
          this.cleanUp(tmpDir, vmId);
        },
      });
    } catch (err) {
      return refused('Firecracker', errorToString(err));
    } finally {
      this.cleanUp(tmpDir, vmId);
    }
  }

  /**
   * Put the script into an ext4 image, the drive that the guest mounts. `mkfs.ext4 -d` fills
   * the image from a directory, which needs neither root nor a loop device.
   */
  private buildTaskDrive(tmpDir: string, script: string): string {
    const sourceDir = path.join(tmpDir, 'task');
    const image = path.join(tmpDir, 'task.ext4');
    mkdirSync(sourceDir);
    writeFileSync(path.join(sourceDir, 'task.mjs'), script);
    const sizeKb = 4096 + 2 * Math.ceil(Buffer.byteLength(script) / 1024);
    execFileSync(
      findProgram('mkfs.ext4')!,
      ['-q', '-F', '-O', '^has_journal', '-m', '0', '-d', sourceDir, image, `${sizeKb}k`],
      { stdio: 'pipe', timeout: 30000 }
    );
    return image;
  }

  private buildVmConfig(
    files: { kernel: string; rootfs: string; task: string },
    opts?: SandboxOptions
  ): string {
    const networkEnabled = this.opts.enableNetwork && opts?.network?.allowed !== false;
    return JSON.stringify({
      'boot-source': {
        kernel_image_path: files.kernel,
        boot_args:
          'console=ttyS0 reboot=k panic=1 pci=off quiet loglevel=1 init=/sbin/overlay-init',
      },
      drives: [
        {
          drive_id: 'rootfs',
          path_on_host: files.rootfs,
          is_root_device: true,
          is_read_only: true,
        },
        { drive_id: 'task', path_on_host: files.task, is_root_device: false, is_read_only: true },
      ],
      'machine-config': {
        vcpu_count: this.opts.vcpuCount ?? 1,
        mem_size_mib: this.opts.memorySizeMb ?? 128,
        smt: false,
      },
      ...(networkEnabled
        ? {
            'network-interfaces': [
              { iface_id: 'eth0', guest_mac: 'AA:FC:00:00:00:01', host_dev_name: 'tap0' },
            ],
          }
        : {}),
    });
  }

  private detectCgroupVersion(): 1 | 2 {
    return this.opts.cgroupVersion ?? (existsSync('/sys/fs/cgroup/cgroup.controllers') ? 2 : 1);
  }

  private buildJailerArgs(firecracker: string, vmId: string, tmpDir: string): string[] {
    const cgroupVersion = this.detectCgroupVersion();
    const args = [
      '--id',
      vmId,
      '--exec-file',
      firecracker,
      '--uid',
      String(JAIL_UID),
      '--gid',
      String(JAIL_UID),
      '--chroot-base-dir',
      tmpDir,
      '--cgroup-version',
      String(cgroupVersion),
    ];
    // Without cgroups the chroot and the user still confine Firecracker, and the VM has a fixed size
    if (cgroupVersion === 2 && canUseCgroups()) {
      const memoryMb = (this.opts.memorySizeMb ?? 128) + VMM_OVERHEAD_MB;
      const period = 100000;
      args.push('--cgroup', `memory.max=${memoryMb * 1024 * 1024}`);
      args.push('--cgroup', `cpu.max=${(this.opts.vcpuCount ?? 1) * period} ${period}`);
    }
    return args;
  }

  /** The kernel and the image are large, so link them where the file system allows it. */
  private placeFile(source: string, target: string): void {
    // A link keeps the permissions of the original, which the user of the jail must be able to read
    if (statSync(source).mode & 0o004) {
      try {
        linkSync(source, target);
        return;
      } catch {
        // another file system
      }
    }
    copyFileSync(source, target, constants.COPYFILE_FICLONE);
    // Made by root in a directory of root; the jail has no other user
    chmodSync(target, 0o644);
  }

  private cleanUp(tmpDir: string, vmId: string): void {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
      // The jailer leaves the cgroup of the VM behind
      const firecracker = this.findFirecracker();
      if (this.findJailer() && firecracker) {
        const cgroup = path.join('/sys/fs/cgroup', path.basename(realpathSync(firecracker)), vmId);
        if (existsSync(cgroup)) rmdirSync(cgroup);
      }
    } catch (e) {
      this.getLogger().debug({ error: String(e), tmpDir }, 'Failed to clean up after the VM');
    }
  }
}
