import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let home: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'sy-cli-'));
});
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

/**
 * Runs the entry point as a program of its own, with the sources of the shared
 * package: its dist/ is missing in a fresh checkout.
 */
function cli(args: string[], closeOutput = false) {
  const child = spawn(
    process.execPath,
    [
      '--conditions=source',
      '--import',
      import.meta.resolve('tsx'),
      join(import.meta.dirname, 'cli.ts'),
      ...args,
    ],
    {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: home, SECUREYEOMAN_PORT: '4001' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  const result = { out: '', err: '' };
  if (closeOutput) child.stdout.destroy();
  else child.stdout.on('data', (chunk) => (result.out += String(chunk)));
  child.stderr.on('data', (chunk) => (result.err += String(chunk)));
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    child.on('close', (code) => {
      resolve({ code, ...result });
    });
  });
}

describe('cli', () => {
  it('lists the commands, and starts no server for a mistyped one', async () => {
    const [help, typo] = await Promise.all([cli(['--help']), cli(['helth'])]);
    expect(help.code).toBe(0);
    expect(help.out).toContain('Usage: secureyeoman <command>');
    expect(help.out).toMatch(/^ {2}workflow /m);
    expect(typo).toMatchObject({ code: 1, out: '' });
    expect(typo.err).toContain('Unknown command: helth');
  });

  it('reads .env from the current directory, and lets the environment win', async () => {
    writeFileSync(join(home, '.env'), 'SECUREYEOMAN_PORT=4002\nSECUREYEOMAN_HOST=0.0.0.0\n');
    const result = await cli(['config', '--json']);
    expect(result).toMatchObject({ code: 0, err: '' });
    expect(JSON.parse(result.out).gateway).toEqual({ host: '0.0.0.0', port: 4001 });
  });

  // Vitest gives every module a "require", so sbom.test.ts would not notice one.
  it('makes the directory for the first baseline of the dependencies', async () => {
    writeFileSync(join(home, 'package-lock.json'), '{"packages":{}}');
    expect(await cli(['sbom', 'deps', 'baseline'])).toMatchObject({ code: 0, err: '' });
    const baseline = join(home, '.secureyeoman', 'dependency-baseline.json');
    expect(readFileSync(baseline, 'utf-8')).toBe('{"packages":{}}');
  });

  it('ends without a crash when nobody reads its output any more', async () => {
    expect(await cli(['help'], true)).toEqual({ code: 141, out: '', err: '' });
  });
});
