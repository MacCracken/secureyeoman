import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const kvm = vi.hoisted(() => ({ usable: true }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    accessSync: (file: string, mode?: number) => {
      if (file !== '/dev/kvm') return actual.accessSync(file, mode);
      if (!kvm.usable) throw new Error('EACCES');
    },
  };
});

vi.mock('./task-process.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./task-process.js')>();
  return { ...actual, canUseCgroups: vi.fn(() => true) };
});

import { FirecrackerSandbox, type FirecrackerSandboxOptions } from './firecracker-sandbox.js';
import { canUseCgroups } from './task-process.js';

/**
 * Stand-ins for the programs, as strict as the real ones where it matters here: mkfs.ext4 makes
 * a file from a directory, and Firecracker takes only files as drives and runs /task.mjs of the
 * second one on a console that ends lines with CR LF. The real programs were tried by hand.
 */
const FAKE_MKFS = `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in -d) dir="$2"; shift ;; *.ext4) image="$1" ;; esac
  shift
done
cp "$dir/task.mjs" "$image"
`;
const FAKE_FIRECRACKER = `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const root = process.env.FAKE_CHROOT ?? '';
const config = JSON.parse(fs.readFileSync(root + args[args.indexOf('--config-file') + 1], 'utf8'));
fs.writeFileSync(__dirname + '/seen.json', JSON.stringify({ args, config, env: process.env }));
for (const file of [config['boot-source'].kernel_image_path, ...config.drives.map((d) => d.path_on_host)]) {
  if (!fs.statSync(root + file).isFile()) {
    console.error('Block device backing file is not a file: ' + file);
    process.exit(1);
  }
}
const drive = config.drives.find((d) => !d.is_root_device);
const input = fs.readFileSync(root + drive.path_on_host);
const guest = spawnSync(process.execPath, ['--input-type=module', '-'], { input, env: {} });
process.stdout.write(guest.stdout.toString().replaceAll('\\n', '\\r\\n'));
`;
const FAKE_JAILER = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const split = args.indexOf('--');
const value = (name) => args[args.indexOf(name) + 1];
fs.writeFileSync(__dirname + '/jailer.json', JSON.stringify(args.slice(0, split)));
const exec = value('--exec-file');
const chroot = path.join(value('--chroot-base-dir'), path.basename(exec), value('--id'), 'root');
const vm = spawnSync(exec, args.slice(split + 1), {
  env: { ...process.env, FAKE_CHROOT: chroot },
  stdio: 'inherit',
});
process.exit(vm.status);
`;

describe('FirecrackerSandbox', () => {
  let dir: string;
  let tmp: string;
  let options: FirecrackerSandboxOptions;
  const seen = () => JSON.parse(readFileSync(path.join(dir, 'seen.json'), 'utf-8'));

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'sy-fc-test-'));
    tmp = path.join(dir, 'tmp');
    mkdirSync(tmp);
    for (const [name, source] of Object.entries({
      'mkfs.ext4': FAKE_MKFS,
      firecracker: FAKE_FIRECRACKER,
      jailer: FAKE_JAILER,
    })) {
      writeFileSync(path.join(dir, name), source);
      chmodSync(path.join(dir, name), 0o755);
    }
    writeFileSync(path.join(dir, 'vmlinux'), 'kernel');
    writeFileSync(path.join(dir, 'rootfs.ext4'), 'rootfs');
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
    vi.stubEnv('TMPDIR', tmp);
    kvm.usable = true;
    options = {
      firecrackerPath: path.join(dir, 'firecracker'),
      jailerPath: path.join(dir, 'jailer'),
      kernelPath: path.join(dir, 'vmlinux'),
      rootfsPath: path.join(dir, 'rootfs.ext4'),
      useJailer: false,
    };
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  describe.runIf(process.platform === 'linux')('on Linux', () => {
    it('runs the task from a drive image and returns its result', async () => {
      const result = await new FirecrackerSandbox(options).run(async () => ({ sum: 1 + 1 }));
      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({ success: true, result: { sum: 2 }, violations: [] });

      const { config } = seen();
      expect(config.drives).toHaveLength(2);
      expect(config.drives[0]).toMatchObject({ is_root_device: true, is_read_only: true });
      expect(config['network-interfaces']).toBeUndefined();
      expect(readdirSync(tmp)).toEqual([]);
    });

    it('returns an error of the task and leaves nothing behind', async () => {
      const result = await new FirecrackerSandbox(options).run(async () => {
        throw new Error('boom');
      });
      expect(result.success).toBe(false);
      expect(result.error?.message).toBe('boom');
      expect(readdirSync(tmp)).toEqual([]);
    });

    it('does not hand the environment of the gateway to Firecracker', async () => {
      vi.stubEnv('SECUREYEOMAN_TEST_SECRET', 'do-not-tell');
      await new FirecrackerSandbox(options).run(async () => 1);
      expect(seen().env.SECUREYEOMAN_TEST_SECRET).toBeUndefined();
    });

    it('ends a VM whose time is up', async () => {
      const result = await new FirecrackerSandbox(options).run(
        async () => {
          for (;;);
        },
        { timeoutMs: 800 }
      );
      expect(result.success).toBe(false);
      expect(result.error?.message).toBe('Firecracker execution timed out after 800ms');
      expect(readdirSync(tmp)).toEqual([]);
    });

    it('attaches the network only when the owner and the task want it', async () => {
      const sandbox = new FirecrackerSandbox({ ...options, enableNetwork: true });
      await sandbox.run(async () => 1);
      expect(seen().config['network-interfaces']).toMatchObject([{ host_dev_name: 'tap0' }]);
      await sandbox.run(async () => 1, { network: { allowed: false } });
      expect(seen().config['network-interfaces']).toBeUndefined();
    });

    it('applies the configured size of the VM', async () => {
      await new FirecrackerSandbox({ ...options, memorySizeMb: 256, vcpuCount: 2 }).run(
        async () => 1
      );
      expect(seen().config['machine-config']).toMatchObject({ mem_size_mib: 256, vcpu_count: 2 });
    });

    it('puts everything the VM needs into the chroot of the jailer', async () => {
      vi.spyOn(process, 'getuid').mockReturnValue(0);
      const seccompFilterPath = path.join(dir, 'filter.bpf');
      writeFileSync(seccompFilterPath, 'filter');
      const sandbox = new FirecrackerSandbox({
        ...options,
        useJailer: true,
        cgroupVersion: 2,
        seccompFilterPath,
      });
      const result = await sandbox.run(async () => 'jailed');
      expect(result.error).toBeUndefined();
      expect(result.result).toBe('jailed');

      const jailer = JSON.parse(readFileSync(path.join(dir, 'jailer.json'), 'utf-8')) as string[];
      expect(jailer[jailer.indexOf('--uid') + 1]).toBe('65534');
      // Room for Firecracker beside the 128 MB of the guest
      expect(jailer).toContain(`memory.max=${192 * 1024 * 1024}`);
      expect(jailer).not.toContain('--seccomp-filter');
      expect(seen().args.slice(-2)).toEqual(['--seccomp-filter', '/seccomp']);
      expect(readdirSync(tmp)).toEqual([]);
      expect(existsSync(path.join(dir, 'rootfs.ext4'))).toBe(true);
    });

    it('uses the jailer without a limit where the host gives no cgroup', async () => {
      vi.spyOn(process, 'getuid').mockReturnValue(0);
      vi.mocked(canUseCgroups).mockReturnValueOnce(false);
      const sandbox = new FirecrackerSandbox({ ...options, useJailer: true, cgroupVersion: 2 });
      expect((await sandbox.run(async () => 'jailed')).result).toBe('jailed');
      const jailer = JSON.parse(readFileSync(path.join(dir, 'jailer.json'), 'utf-8')) as string[];
      expect(jailer).not.toContain('--cgroup');
    });

    it('starts Firecracker directly without root, unless the jailer is asked for', async () => {
      vi.spyOn(process, 'getuid').mockReturnValue(1000);
      const direct = new FirecrackerSandbox({ ...options, useJailer: undefined });
      expect((await direct.run(async () => 1)).success).toBe(true);
      expect(existsSync(path.join(dir, 'jailer.json'))).toBe(false);

      const jailed = await new FirecrackerSandbox({ ...options, useJailer: true }).run(
        async () => 1
      );
      expect(jailed.success).toBe(false);
      expect(jailed.error?.message).toContain('jailer');
    });
  });

  it('refuses the task, and says why, when the VM cannot be started', async () => {
    kvm.usable = false;
    const task = vi.fn(async () => 'ran on the host');
    const sandbox = new FirecrackerSandbox({ ...options, rootfsPath: '/no/such/rootfs.ext4' });
    const result = await sandbox.run(task);
    expect(task).not.toHaveBeenCalled();
    expect(sandbox.isAvailable()).toBe(false);
    expect(result.success).toBe(false);
    if (process.platform === 'linux') {
      expect(result.error?.message).toContain('/dev/kvm');
      expect(result.error?.message).toContain('guest image');
    }
  });
});
