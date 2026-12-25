import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyAgnosSandbox } from './sy-agnos-sandbox.js';
import type { AgnosClient } from '../integrations/agnos/agnos-client.js';
import { ToolOutputScanner } from '../security/tool-output-scanner.js';

/** Stands in for docker: knows one image, runs what comes over standard input, notes the calls. */
const FAKE_DOCKER = `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(__dirname + '/calls', JSON.stringify(args) + '\\n');
if (args[0] === 'image') process.exit(args[2] === 'sy-agnos:latest' ? 0 : 1);
if (args[0] !== 'run') process.exit(0);
if (args.includes('cat')) {
  console.log(fs.readFileSync(__dirname + '/release', 'utf8'));
} else {
  const command = args.slice(args.indexOf('sy-agnos:latest') + 2);
  process.exit(spawnSync(process.execPath, command, { stdio: 'inherit', env: {} }).status);
}
`;

describe('SyAgnosSandbox', () => {
  let dir: string;
  const calls = () =>
    readFileSync(path.join(dir, 'calls'), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'sy-agnos-test-'));
    writeFileSync(path.join(dir, 'docker'), FAKE_DOCKER);
    chmodSync(path.join(dir, 'docker'), 0o755);
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('isAvailable', () => {
    it.runIf(process.platform === 'linux')('needs the image', () => {
      expect(new SyAgnosSandbox().isAvailable()).toBe(true);
      expect(new SyAgnosSandbox({ imageName: 'other:latest' }).isAvailable()).toBe(false);
    });

    it('returns false on non-linux platforms', () => {
      const origPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      const sandbox = new SyAgnosSandbox();
      expect(sandbox.isAvailable()).toBe(false);
      Object.defineProperty(process, 'platform', { value: origPlatform });
    });
  });

  describe('getCapabilities', () => {
    it('returns capabilities with syAgnos field', () => {
      const sandbox = new SyAgnosSandbox();
      const caps = sandbox.getCapabilities();
      expect(caps.namespaces).toBe(true);
      expect(caps.rlimits).toBe(true);
      expect('syAgnos' in caps).toBe(true);
    });
  });

  describe('detectStrength', () => {
    it.each([
      ['minimal', 80],
      ['dmverity', 85],
      ['tpm_measured', 88],
    ])('ranks the tier %s as %i', (tier, strength) => {
      writeFileSync(path.join(dir, 'release'), JSON.stringify({ tier, version: '1.0' }));
      expect(new SyAgnosSandbox().detectStrength()).toBe(strength);
    });

    it('takes an image without a release file for the minimal tier', () => {
      expect(new SyAgnosSandbox().detectStrength()).toBe(80);
    });
  });

  describe('verifyAttestation', () => {
    it('returns true when PCR values and signature are present', async () => {
      const sandbox = new SyAgnosSandbox();
      const pcr = 'a'.repeat(64); // valid 64-char hex
      const mockClient = {
        getAttestation: vi.fn().mockResolvedValue({
          pcr_values: { '8': pcr, '9': pcr, '10': pcr },
          signature: 'a'.repeat(64),
          algorithm: 'SHA256',
          timestamp: '2026-03-18T00:00:00Z',
        }),
      } as unknown as AgnosClient;

      expect(await sandbox.verifyAttestation(mockClient)).toBe(true);
    });

    it('returns false when a required PCR is missing', async () => {
      const sandbox = new SyAgnosSandbox();
      const mockClient = {
        getAttestation: vi.fn().mockResolvedValue({
          pcr_values: { '8': 'abc', '9': 'def' }, // missing PCR 10
          signature: 'hmac-signature-value',
          algorithm: 'SHA256',
          timestamp: '2026-03-18T00:00:00Z',
        }),
      } as unknown as AgnosClient;

      expect(await sandbox.verifyAttestation(mockClient)).toBe(false);
    });

    it('returns false when signature is empty', async () => {
      const sandbox = new SyAgnosSandbox();
      const mockClient = {
        getAttestation: vi.fn().mockResolvedValue({
          pcr_values: { '8': 'abc', '9': 'def', '10': 'ghi' },
          signature: '',
          algorithm: 'SHA256',
          timestamp: '2026-03-18T00:00:00Z',
        }),
      } as unknown as AgnosClient;

      expect(await sandbox.verifyAttestation(mockClient)).toBe(false);
    });

    it('returns false when attestation call fails', async () => {
      const sandbox = new SyAgnosSandbox();
      const mockClient = {
        getAttestation: vi.fn().mockRejectedValue(new Error('unreachable')),
      } as unknown as AgnosClient;

      expect(await sandbox.verifyAttestation(mockClient)).toBe(false);
    });
  });

  describe('run', () => {
    it('refuses the task when the image is missing', async () => {
      const task = vi.fn(async () => 'ran on the host');
      const result = await new SyAgnosSandbox({ imageName: 'other:latest' }).run(task);
      expect(task).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('other:latest');
    });

    describe.runIf(process.platform === 'linux')('on Linux', () => {
      it('runs the task in a container without rights and returns its result', async () => {
        vi.stubEnv('SECUREYEOMAN_TEST_SECRET', 'do-not-tell');
        const result = await new SyAgnosSandbox().run(async () => 6 * 7, {
          resources: { maxMemoryMb: 64, maxFileSizeMb: 1 },
        });
        expect(result.error).toBeUndefined();
        expect(result.result).toBe(42);
        const run = calls().find((call) => call[0] === 'run')!;
        expect(run).toEqual(
          expect.arrayContaining([
            '--read-only',
            '--network=none',
            '--cap-drop=ALL',
            '--security-opt=no-new-privileges',
            // The limit of the owner, not the default, and no swap beside it
            '--memory=64m',
            '--memory-swap=64m',
            `--ulimit=fsize=${1024 * 1024}`,
          ])
        );
        expect(run.join(' ')).not.toContain('do-not-tell');
      });

      it('stops the container when the time is up, not only the client', async () => {
        const result = await new SyAgnosSandbox().run(
          async () => {
            for (;;);
          },
          { timeoutMs: 800 }
        );
        expect(result.success).toBe(false);
        expect(result.error?.message).toBe('sy-agnos execution timed out after 800ms');
        const name = calls()
          .find((call) => call[0] === 'run')!
          .find((arg) => arg.startsWith('--name='))!
          .slice('--name='.length);
        await vi.waitFor(() => {
          expect(calls()).toContainEqual(['rm', '--force', name]);
        });
      });

      it('stops the container when the gateway exits', async () => {
        const others = process.listeners('exit');
        const result = new SyAgnosSandbox().run(async () => {
          for (;;);
        });
        const [atExit] = process.listeners('exit').filter((listener) => !others.includes(listener));
        atExit!.call(process, 0);
        expect((await result).success).toBe(false);
        // The second one is that of run(), which a gateway that really exits does not reach
        await vi.waitFor(() => {
          expect(calls().filter((call) => call[0] === 'rm')).toHaveLength(2);
        });
      });

      it.each(['HIGH', 'CRITICAL'])('blocks a result with a %s finding', async (severity) => {
        const scanBytes = vi
          .fn()
          .mockResolvedValue({ findings: [{ severity, description: 'a private key' }] });
        const sandbox = new SyAgnosSandbox({
          agnosClient: { scanBytes } as unknown as AgnosClient,
          outputScanner: new ToolOutputScanner(),
          blockHighSeverity: true,
        });
        const result = await sandbox.run(async () => 'secret');
        expect(result.success).toBe(false);
        expect(result.result).toBeUndefined();
        expect(result.violations).toMatchObject([{ type: 'scanning' }]);
      });
    });
  });
});
