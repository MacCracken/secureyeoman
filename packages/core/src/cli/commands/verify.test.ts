import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { runCommand } from '../__tests__/run-command.js';
import { verifyCommand } from './verify.js';

function createStreams() {
  let stdoutBuf = '';
  let stderrBuf = '';
  const stdout = {
    write: (s: string) => {
      stdoutBuf += s;
      return true;
    },
  } as NodeJS.WritableStream;
  const stderr = {
    write: (s: string) => {
      stderrBuf += s;
      return true;
    },
  } as NodeJS.WritableStream;
  return { stdout, stderr, getStdout: () => stdoutBuf, getStderr: () => stderrBuf };
}

describe('verify command', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prints help with --help', async () => {
    const { stdout, stderr, getStdout } = createStreams();
    const code = await verifyCommand.run({ argv: ['--help'], stdout, stderr });
    expect(code).toBe(0);
    expect(getStdout()).toContain('SHA256SUMS');
    expect(getStdout()).toContain('cosign');
    expect(getStdout()).toContain('binary');
  });

  it('prints help with -h', async () => {
    const { stdout, stderr, getStdout } = createStreams();
    const code = await verifyCommand.run({ argv: ['-h'], stdout, stderr });
    expect(code).toBe(0);
    expect(getStdout()).toContain('Verify');
  });

  it('returns 1 when no binary path given', async () => {
    const { stdout, stderr, getStderr } = createStreams();
    const code = await verifyCommand.run({ argv: [], stdout, stderr });
    expect(code).toBe(1);
    expect(getStderr()).toContain('binary path required');
  });

  it('has name "verify"', () => {
    expect(verifyCommand.name).toBe('verify');
  });

  describe('with a release', () => {
    const name = 'secureyeoman-1.2.3-linux-x64';
    const path = process.env.PATH;
    let dir: string;
    let binary: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'sy-verify-'));
      binary = join(dir, name);
      writeFileSync(binary, 'program');
      const hash = createHash('sha256').update('program').digest('hex');
      writeFileSync(join(dir, 'SHA256SUMS'), `${hash}  ${name}\n`);
      // Stands in for cosign: notes its arguments and is content.
      const cosign = join(dir, 'cosign');
      writeFileSync(cosign, `#!/bin/sh\necho "$@" >> '${dir}/calls'\n`);
      chmodSync(cosign, 0o755);
      process.env.PATH = `${dir}:${path}`;
    });

    afterEach(() => {
      process.env.PATH = path;
      rmSync(dir, { recursive: true, force: true });
    });

    it('accepts the right checksum and refuses a wrong one', async () => {
      expect((await runCommand(verifyCommand, [binary])).code).toBe(0);
      writeFileSync(binary, 'changed');
      const { code, out } = await runCommand(verifyCommand, [binary]);
      expect(code).toBe(1);
      expect(out).toContain('FAIL');
      expect(out).toContain(createHash('sha256').update('changed').digest('hex'));
    });

    it('says that the binary is not there', async () => {
      const { code, out, err } = await runCommand(verifyCommand, [join(dir, 'missing')]);
      expect(code).toBe(1);
      expect(err).toContain('Binary not found');
      expect(out).toBe('');
    });

    it('says that SHA256SUMS does not name the binary', async () => {
      writeFileSync(join(dir, 'renamed'), 'program');
      const { code, err } = await runCommand(verifyCommand, [join(dir, 'renamed')]);
      expect(code).toBe(1);
      expect(err).toContain('No checksum found for "renamed"');
    });

    it('tells cosign who signs the releases', async () => {
      const { code, out } = await runCommand(verifyCommand, [binary, '--cosign']);
      expect(code).toBe(0);
      expect(out).toContain('Cosign: PASS');
      const args = readFileSync(join(dir, 'calls'), 'utf-8');
      expect(args).toContain(
        '--certificate-identity https://github.com/MacCracken/secureyeoman/.github/workflows/release-binary.yml@refs/tags/1.2.3 '
      );
      expect(args).toContain(
        '--certificate-oidc-issuer https://token.actions.githubusercontent.com '
      );
    });

    it('asks for the identity when the name does not tell the release', async () => {
      const { code, err } = await runCommand(verifyCommand, [join(dir, 'renamed'), '--cosign']);
      expect(code).toBe(1);
      expect(err).toContain('--identity');
    });
  });
});
