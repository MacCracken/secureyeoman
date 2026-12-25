/**
 * LinuxSandbox with enforceLandlock, against the kernel of this host. Hosts without Landlock, or
 * with a setpriv that does not know it yet, run only the last part.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LinuxSandbox } from './linux-sandbox.js';
import * as taskProcess from './task-process.js';

vi.mock('./task-process.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./task-process.js')>();
  return {
    ...actual,
    findProgram: vi.fn(actual.findProgram),
    runTaskProcess: vi.fn(actual.runTaskProcess),
  };
});

/** A task whose source is the given text: vitest rewrites `import()` in a function of this file. */
const task = (source: string) =>
  Object.assign(async () => undefined as any, { toString: () => source });

const capabilities = new LinuxSandbox().getCapabilities();

describe.runIf(process.platform === 'linux' && capabilities.landlock)('Landlock', () => {
  const sandbox = new LinuxSandbox({ enforceLandlock: true });
  let dir: string;
  let tmp: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'sy-ll-test-'));
    tmp = path.join(dir, 'tmp');
    for (const name of ['tmp', 'read', 'write']) mkdirSync(path.join(dir, name));
    writeFileSync(path.join(dir, 'read', 'file'), 'content');
    writeFileSync(path.join(dir, 'secret'), 'secret');
    vi.stubEnv('TMPDIR', tmp);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('is available and runs a task in a process of its own', async () => {
    expect(sandbox.isAvailable()).toBe(true);
    const result = await sandbox.run(async () => process.pid);
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.result).not.toBe(process.pid);
    expect(result.violations).toEqual([]);
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('lets the task use the allowed paths and no others', async () => {
    const result = await sandbox.run(
      task(`async () => {
        const fs = await import('node:fs');
        const attempt = (fn) => { try { return fn() ?? 'done'; } catch (err) { return err.code; } };
        const dir = ${JSON.stringify(dir)};
        return {
          read: attempt(() => fs.readFileSync(dir + '/read/file', 'utf-8')),
          write: attempt(() => fs.writeFileSync(dir + '/write/file', 'x')),
          writeToRead: attempt(() => fs.writeFileSync(dir + '/read/file', 'x')),
          outside: attempt(() => fs.readFileSync(dir + '/secret', 'utf-8')),
          traversal: attempt(() => fs.readFileSync(dir + '/read/../secret', 'utf-8')),
          passwd: attempt(() => fs.readFileSync('/etc/passwd', 'utf-8')),
        };
      }`),
      {
        filesystem: {
          readPaths: [path.join(dir, 'read'), path.join(dir, 'missing')],
          writePaths: [path.join(dir, 'write')],
          execPaths: [],
        },
      }
    );
    expect(result.error).toBeUndefined();
    expect(result.result).toEqual({
      read: 'content',
      write: 'done',
      writeToRead: 'EACCES',
      outside: 'EACCES',
      traversal: 'EACCES',
      passwd: 'EACCES',
    });
    expect(existsSync(path.join(dir, 'write', 'file'))).toBe(true);
  });

  it('keeps the secrets of the gateway from the task', async () => {
    vi.stubEnv('SECUREYEOMAN_TEST_SECRET', 'do-not-tell');
    const result = await sandbox.run(
      task(`async () => {
        const fs = await import('node:fs');
        try {
          return fs.readFileSync('/proc/${process.pid}/environ', 'utf-8');
        } catch {
          return JSON.stringify(process.env);
        }
      }`)
    );
    expect(result.success).toBe(true);
    expect(result.result).not.toContain('do-not-tell');
  });

  it('starts no program that is not allowed', async () => {
    const result = await sandbox.run(
      task(`async () => (await import('node:child_process')).execFileSync('/bin/sh', ['-c', 'id'])`)
    );
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('EACCES');
  });

  it('limits the size of a file and the memory', async () => {
    const filesystem = { readPaths: [], writePaths: [path.join(dir, 'write')], execPaths: [] };
    const big = await sandbox.run(
      task(`async () => (await import('node:fs')).writeFileSync(
        ${JSON.stringify(path.join(dir, 'write', 'big'))}, Buffer.alloc(3e6))`),
      { filesystem, resources: { maxFileSizeMb: 1 } }
    );
    expect(big.error?.message).toContain('EFBIG');

    const hungry = await sandbox.run(
      task(`async () => {
        const all = [];
        for (;;) {
          all.push(Buffer.alloc(1e6, 1));
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
      }`),
      { resources: { maxMemoryMb: 200 }, timeoutMs: 20000 }
    );
    expect(hungry.success).toBe(false);
    expect(hungry.error?.message).toContain('more than 200 MB of memory');
  });

  /** Tries to connect; the answer is what the service says, or the code of the error. */
  const connect = (target: string) =>
    task(`async () => {
      const net = await import('node:net');
      return new Promise((resolve) => {
        const socket = net.connect(${target});
        socket.on('data', (data) => resolve(data.toString()));
        socket.on('error', (err) => resolve(err.code));
      });
    }`);
  const listen = async (address: string | number) => {
    const server = net.createServer((socket) => socket.end('hello'));
    await new Promise<void>((resolve) => server.listen(address, resolve));
    return server;
  };

  it('cuts the task off the network when its options say so', async () => {
    const server = await listen(0);
    const task = connect(`${(server.address() as net.AddressInfo).port}, '127.0.0.1'`);
    expect((await sandbox.run(task)).result).toBe('hello');
    const denied = await sandbox.run(task, { network: { allowed: false } });
    expect(denied.result).toBe('EACCES');
    server.close();
  });

  it('keeps the task from services behind a Unix socket, even with the network', async () => {
    const server = await listen(path.join(dir, 'socket'));
    const result = await sandbox.run(connect(JSON.stringify(path.join(dir, 'socket'))), {
      filesystem: { readPaths: [dir], writePaths: [], execPaths: [] },
      network: { allowed: true },
    });
    expect(result.result).toBe('EACCES');
    server.close();
  });

  it('keeps the task from the permissions of a file that it may not open', async () => {
    const secret = path.join(dir, 'secret');
    const { mode, mtimeMs } = statSync(secret);
    const result = await sandbox.run(
      task(`async () => {
        const fs = await import('node:fs');
        const attempt = (fn) => { try { fn(); return 'done'; } catch (err) { return err.code; } };
        const file = ${JSON.stringify(secret)};
        return [
          attempt(() => fs.chmodSync(file, 0o777)),
          attempt(() => fs.utimesSync(file, 1, 1)),
        ];
      }`)
    );
    expect(result.result).toEqual(['EACCES', 'EACCES']);
    expect(statSync(secret)).toMatchObject({ mode, mtimeMs });
  });

  it('keeps the task from other processes, and ends the ones that it leaves behind', async () => {
    const late = path.join(dir, 'write', 'late');
    const child = `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(late)}, ''), 1000)`;
    const result = await sandbox.run(
      task(`async () => {
        const { spawn } = await import('node:child_process');
        const options = { detached: true, stdio: 'ignore' };
        spawn(process.execPath, ['-e', ${JSON.stringify(child)}], options).unref();
        await new Promise((resolve) => setTimeout(resolve, 300));
        try { return process.kill(${process.pid}, 0); } catch (err) { return err.code; }
      }`),
      { filesystem: { readPaths: [], writePaths: [path.join(dir, 'write')], execPaths: [] } }
    );
    // In a process namespace of its own the task does not even see the gateway
    expect(result.result).toBe(capabilities.namespaces ? 'ESRCH' : 'EACCES');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(existsSync(late)).toBe(false);
  });

  it('ends the task when the gateway is killed', async () => {
    const late = path.join(dir, 'write', 'late');
    vi.mocked(taskProcess.runTaskProcess).mockImplementationOnce(async ({ command, args }) => {
      // Stands in for the gateway: starts the task and is killed before the task is done
      const gateway = `
        const [command, ...args] = process.argv.slice(1);
        require('node:child_process').spawn(command, args, { detached: true, stdio: 'ignore' });
        setTimeout(() => process.kill(process.pid, 'SIGKILL'), 700);`;
      spawnSync(process.execPath, ['-e', gateway, '--', command, ...args]);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return { success: true, violations: [] };
    });
    await sandbox.run(
      task(`async () => {
        const fs = await import('node:fs');
        setTimeout(() => fs.writeFileSync(${JSON.stringify(late)}, ''), 1500);
        return new Promise(() => {});
      }`),
      { filesystem: { readPaths: [], writePaths: [path.join(dir, 'write')], execPaths: [] } }
    );
    expect(existsSync(late)).toBe(false);
  });
});

describe('without Landlock', () => {
  it('refuses the task instead of running it in the gateway process', async () => {
    vi.mocked(taskProcess.findProgram).mockReturnValue(null);
    const sandbox = new LinuxSandbox({ enforceLandlock: true });
    const fn = vi.fn(async () => 'ran in the gateway');
    const result = await sandbox.run(fn);
    expect(sandbox.getCapabilities().landlock).toBe(false);
    expect(sandbox.isAvailable()).toBe(false);
    expect(fn).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('Landlock');
    vi.mocked(taskProcess.findProgram).mockReset();
  });
});
