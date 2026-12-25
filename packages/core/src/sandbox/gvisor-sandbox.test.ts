import {
  chmodSync,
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
import { GVisorSandbox } from './gvisor-sandbox.js';

/**
 * Stands in for runsc: checks the bundle the way the real one does, runs the script of the
 * bundle and notes the calls. The real program was tried by hand.
 */
const FAKE_RUNSC = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(__dirname + '/calls', JSON.stringify(args) + '\\n');
const command = args.find((a) => !a.startsWith('--'));
if (command !== 'run') process.exit(0);
const bundle = args[args.indexOf('--bundle') + 1];
const config = JSON.parse(fs.readFileSync(path.join(bundle, 'config.json'), 'utf8'));
fs.writeFileSync(__dirname + '/config.json', JSON.stringify(config));
for (const mount of config.mounts.filter((m) => m.type === 'bind')) {
  if (!fs.existsSync(mount.source)) {
    console.error('failed to mount: no such file: ' + mount.source);
    process.exit(128);
  }
}
const script = path.join(bundle, config.root.path, config.process.args.at(-1));
if (!fs.existsSync(script)) {
  console.error('Cannot find module ' + config.process.args.at(-1));
  process.exit(1);
}
const env = Object.fromEntries(config.process.env.map((e) => e.split(/=(.*)/s).slice(0, 2)));
process.exit(spawnSync(process.execPath, [script], { stdio: 'inherit', env }).status ?? 137);
`;

describe('GVisorSandbox', () => {
  let dir: string;
  let tmp: string;
  let sandbox: GVisorSandbox;
  const config = () => JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf-8'));
  const calls = () =>
    readFileSync(path.join(dir, 'calls'), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'sy-gv-test-'));
    tmp = path.join(dir, 'tmp');
    mkdirSync(tmp);
    writeFileSync(path.join(dir, 'runsc'), FAKE_RUNSC);
    chmodSync(path.join(dir, 'runsc'), 0o755);
    vi.stubEnv('TMPDIR', tmp);
    sandbox = new GVisorSandbox({ runscPath: path.join(dir, 'runsc') });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  describe.runIf(process.platform === 'linux')('on Linux', () => {
    it('runs the task with the libraries of the interpreter and returns its result', async () => {
      vi.stubEnv('SECUREYEOMAN_TEST_SECRET', 'do-not-tell');
      const result = await sandbox.run(async () => Object.keys(process.env));
      expect(result.error).toBeUndefined();
      expect(result.success).toBe(true);
      expect(result.result).not.toContain('SECUREYEOMAN_TEST_SECRET');

      const mounted = config().mounts.map((m: { destination: string }) => m.destination);
      expect(mounted).toContain('/usr/local/bin/node');
      expect(mounted.some((m: string) => m.includes('/lib'))).toBe(true);
      expect(readdirSync(tmp)).toEqual([]);
    });

    it('gives the task only the paths of the options, and never /tmp of the host', async () => {
      const missing = path.join(dir, 'missing');
      const result = await sandbox.run(async () => 1, {
        filesystem: { readPaths: [dir, missing], writePaths: [tmp], execPaths: [] },
      });
      expect(result.success).toBe(true);
      const mounts = config().mounts as { destination: string; type: string; options: string[] }[];
      expect(mounts.find((m) => m.destination === '/tmp')?.type).toBe('tmpfs');
      expect(mounts.find((m) => m.destination === dir)?.options).toContain('ro');
      expect(mounts.find((m) => m.destination === tmp)?.options).toContain('rw');
      expect(mounts.find((m) => m.destination === missing)).toBeUndefined();
    });

    it('connects the task to the network only when its options say so', async () => {
      await sandbox.run(async () => 1);
      await sandbox.run(async () => 1, { network: { allowed: true } });
      const never = new GVisorSandbox({
        runscPath: path.join(dir, 'runsc'),
        networkEnabled: false,
      });
      await never.run(async () => 1, { network: { allowed: true } });
      const networks = calls()
        .filter((call) => call.includes('run'))
        .map((call) => call.find((arg) => arg.startsWith('--network')));
      expect(networks).toEqual(['--network=none', '--network=host', '--network=none']);
    });

    it('limits the size of a file', async () => {
      await sandbox.run(async () => 1, { resources: { maxFileSizeMb: 2 } });
      const bytes = 2 * 1024 * 1024;
      expect(config().process.rlimits).toContainEqual({
        type: 'RLIMIT_FSIZE',
        hard: bytes,
        soft: bytes,
      });
    });

    it('limits memory and swap in a cgroup of its own', async () => {
      await sandbox.run(async () => 1, { resources: { maxMemoryMb: 64, maxCpuPercent: 25 } });
      const { cgroupsPath, resources } = config().linux;
      expect(cgroupsPath).toMatch(/^\/secureyeoman\/sy-gvisor-/);
      expect(resources).toEqual({
        memory: { limit: 64 * 1024 * 1024, swap: 64 * 1024 * 1024 },
        cpu: { quota: 25000, period: 100000 },
      });
    });

    it('runs rootless without root', async () => {
      vi.spyOn(process, 'getuid').mockReturnValue(1000);
      await sandbox.run(async () => 1);
      expect(calls()[0]).toEqual(expect.arrayContaining(['--rootless', '--ignore-cgroups']));
    });

    it('removes the container when the time is up', async () => {
      const result = await sandbox.run(
        async () => {
          for (;;);
        },
        { timeoutMs: 800 }
      );
      expect(result.success).toBe(false);
      expect(result.error?.message).toBe('gVisor execution timed out after 800ms');
      const [started, removed] = calls();
      expect(removed).toEqual(expect.arrayContaining(['delete', '--force', started!.at(-1)]));
      expect(readdirSync(tmp)).toEqual([]);
    });

    it('removes the container when the gateway exits', async () => {
      const others = process.listeners('exit');
      const result = sandbox.run(async () => {
        for (;;);
      });
      const [atExit] = process.listeners('exit').filter((listener) => !others.includes(listener));
      await vi.waitFor(() => {
        expect(calls()).toHaveLength(1);
      });
      atExit!.call(process, 0);
      // At once: nothing that has to wait happens any more while a process exits
      expect(calls()[1]).toEqual(expect.arrayContaining(['delete', '--force']));
      expect(readdirSync(tmp)).toEqual([]);
      await result;
    });
  });

  it('refuses the task when runsc is missing', async () => {
    const without = new GVisorSandbox({ runscPath: '/no/such/runsc' });
    const task = vi.fn(async () => 'ran on the host');
    const result = await without.run(task);
    expect(task).not.toHaveBeenCalled();
    // A failed search was once taken for a found program by the next question
    expect(without.isAvailable()).toBe(false);
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('runsc is not installed');
  });
});
