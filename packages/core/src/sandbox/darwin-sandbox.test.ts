import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DarwinSandbox } from './darwin-sandbox.js';

describe('DarwinSandbox', () => {
  const sandbox = new DarwinSandbox();

  describe('getCapabilities()', () => {
    it('reports darwin platform capabilities', () => {
      const caps = sandbox.getCapabilities();
      expect(caps.platform).toBe('darwin');
      expect(caps.landlock).toBe(false);
      expect(caps.seccomp).toBe(false);
      expect(caps.namespaces).toBe(false);
      expect(caps.rlimits).toBe(false);
    });
  });

  describe('isAvailable()', () => {
    it('returns false on non-macOS platforms', () => {
      if (process.platform !== 'darwin') {
        expect(sandbox.isAvailable()).toBe(false);
      }
    });
  });

  describe('generateProfile()', () => {
    it('generates a deny-default profile', () => {
      const profile = sandbox.generateProfile();
      expect(profile).toContain('(version 1)');
      expect(profile).toContain('(deny default)');
    });

    it('includes system read paths', () => {
      const profile = sandbox.generateProfile();
      expect(profile).toContain('(allow file-read* (subpath "/usr"))');
      expect(profile).toContain('(allow file-read* (subpath "/System"))');
    });

    it('includes user-specified read paths', () => {
      const profile = sandbox.generateProfile({
        filesystem: {
          readPaths: ['/tmp/data'],
          writePaths: [],
          execPaths: [],
        },
      });
      expect(profile).toContain('(allow file-read* (subpath "/tmp/data"))');
    });

    it('includes user-specified write paths with read access', () => {
      const profile = sandbox.generateProfile({
        filesystem: {
          readPaths: [],
          writePaths: ['/tmp/output'],
          execPaths: [],
        },
      });
      expect(profile).toContain('(allow file-read* (subpath "/tmp/output"))');
      expect(profile).toContain('(allow file-write* (subpath "/tmp/output"))');
    });

    it('allows network by default', () => {
      const profile = sandbox.generateProfile();
      expect(profile).toContain('(allow network*)');
    });

    it('allows no network at all when disabled, not even the services of this host', () => {
      const profile = sandbox.generateProfile({
        network: { allowed: false },
      });
      expect(profile).not.toContain('(allow network');
    });

    it('keeps a path from adding rules of its own', () => {
      const profile = sandbox.generateProfile({
        filesystem: {
          readPaths: ['/tmp/a")) (allow file-read* (subpath "/'],
          writePaths: [],
          execPaths: [],
        },
      });
      expect(profile).toContain('(subpath "/tmp/a\\")) (allow file-read* (subpath \\"")');
      expect(profile).not.toContain('(subpath "/"))');
    });
  });

  describe('run()', () => {
    /** Stands in for sandbox-exec: notes the profile and runs the command. */
    const FAKE_SANDBOX_EXEC = `#!/bin/sh
[ "$1" = "-p" ] || exit 64
printf '%s' "$2" > "$(dirname "$0")/profile"
shift 2
exec "$@"
`;
    const platform = process.platform;
    let dir: string;
    let tmp: string;

    beforeEach(() => {
      dir = mkdtempSync(path.join(os.tmpdir(), 'sy-dw-test-'));
      tmp = path.join(dir, 'tmp');
      mkdirSync(tmp);
      vi.stubEnv('TMPDIR', tmp);
    });
    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: platform });
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    });

    it('refuses the task where there is no sandbox-exec', async () => {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      const task = vi.fn(async () => 'ran in the gateway');
      const result = await sandbox.run(task);
      expect(task).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('sandbox-exec');
    });

    it('runs the task in a process under the profile, not in the gateway', async () => {
      writeFileSync(path.join(dir, 'sandbox-exec'), FAKE_SANDBOX_EXEC);
      chmodSync(path.join(dir, 'sandbox-exec'), 0o755);
      vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      const link = path.join(dir, 'link');
      symlinkSync(tmp, link);

      const result = await sandbox.run(async () => process.pid, {
        filesystem: { readPaths: [link], writePaths: [], execPaths: [] },
        network: { allowed: false },
      });
      expect(result.error).toBeUndefined();
      expect(result.success).toBe(true);
      expect(result.result).not.toBe(process.pid);

      const profile = readFileSync(path.join(dir, 'profile'), 'utf-8');
      expect(profile).toContain('(deny default)');
      // macOS compares the real path, so a rule for the link would allow nothing
      expect(profile).toContain(`(allow file-read* (subpath "${tmp}"))`);
      expect(readdirSync(tmp)).toEqual([]);
    });
  });
});
