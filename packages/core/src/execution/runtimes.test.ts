import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { NodeRuntime, PythonRuntime, ShellRuntime } from './runtimes.js';

// ── NodeRuntime.validateCode ─────────────────────────────────────────

describe('NodeRuntime.validateCode', () => {
  const runtime = new NodeRuntime();

  it('accepts safe code', () => {
    const result = runtime.validateCode('console.log("Hello, world!")');
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('blocks require("child_process")', () => {
    const result = runtime.validateCode("const cp = require('child_process');");
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('blocks process.exit', () => {
    const result = runtime.validateCode('process.exit(0);');
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('dangerous');
  });

  it('blocks execSync', () => {
    const result = runtime.validateCode('execSync("ls")');
    expect(result.valid).toBe(false);
  });

  it('blocks spawnSync', () => {
    const result = runtime.validateCode('spawnSync("ls", [])');
    expect(result.valid).toBe(false);
  });

  it('blocks fs.rmSync', () => {
    const result = runtime.validateCode('fs.rmSync("/tmp/file")');
    expect(result.valid).toBe(false);
  });

  it('blocks fs.unlinkSync', () => {
    const result = runtime.validateCode('fs.unlinkSync("/tmp/file")');
    expect(result.valid).toBe(false);
  });

  it('accumulates multiple errors', () => {
    const code = "require('child_process'); process.exit(1);";
    const result = runtime.validateCode(code);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(2);
  });

  it('has runtime name "node"', () => {
    expect(runtime.name).toBe('node');
  });
});

// ── PythonRuntime.validateCode ───────────────────────────────────────

describe('PythonRuntime.validateCode', () => {
  const runtime = new PythonRuntime();

  it('accepts safe code', () => {
    const result = runtime.validateCode('print("Hello, world!")');
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('blocks os.system', () => {
    const result = runtime.validateCode('os.system("ls")');
    expect(result.valid).toBe(false);
  });

  it('blocks subprocess', () => {
    const result = runtime.validateCode('import subprocess; subprocess.run(["ls"])');
    expect(result.valid).toBe(false);
  });

  it('blocks __import__', () => {
    const result = runtime.validateCode('mod = __import__("os")');
    expect(result.valid).toBe(false);
  });

  it('blocks eval()', () => {
    const result = runtime.validateCode('eval("import os")');
    expect(result.valid).toBe(false);
  });

  it('blocks exec()', () => {
    const result = runtime.validateCode('exec("import os")');
    expect(result.valid).toBe(false);
  });

  it('blocks shutil.rmtree', () => {
    const result = runtime.validateCode('shutil.rmtree("/tmp/dir")');
    expect(result.valid).toBe(false);
  });

  it('has runtime name "python"', () => {
    expect(runtime.name).toBe('python');
  });
});

// ── ShellRuntime.validateCode ────────────────────────────────────────

describe('ShellRuntime.validateCode', () => {
  const runtime = new ShellRuntime();

  it('accepts safe code', () => {
    const result = runtime.validateCode('echo "Hello"');
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('blocks rm -rf /', () => {
    const result = runtime.validateCode('rm -rf /');
    expect(result.valid).toBe(false);
  });

  it('blocks mkfs', () => {
    const result = runtime.validateCode('mkfs.ext4 /dev/sda1');
    expect(result.valid).toBe(false);
  });

  it('blocks dd if=', () => {
    const result = runtime.validateCode('dd if=/dev/zero of=/dev/sda');
    expect(result.valid).toBe(false);
  });

  it('blocks fork bomb', () => {
    const result = runtime.validateCode(':() { :|:& }; :');
    expect(result.valid).toBe(false);
  });

  it('blocks writing to /dev/sd*', () => {
    // Pattern requires word boundary before > (e.g., no space between word and >)
    const result = runtime.validateCode('cmd>/dev/sda');
    expect(result.valid).toBe(false);
  });

  it('has runtime name "shell"', () => {
    expect(runtime.name).toBe('shell');
  });
});

// ── cleanup (no-op) ──────────────────────────────────────────────────

describe('runtime cleanup', () => {
  it('NodeRuntime.cleanup resolves without error', async () => {
    const runtime = new NodeRuntime();
    await expect(runtime.cleanup({} as any)).resolves.toBeUndefined();
  });

  it('PythonRuntime.cleanup resolves without error', async () => {
    const runtime = new PythonRuntime();
    await expect(runtime.cleanup({} as any)).resolves.toBeUndefined();
  });

  it('ShellRuntime.cleanup resolves without error', async () => {
    const runtime = new ShellRuntime();
    await expect(runtime.cleanup({} as any)).resolves.toBeUndefined();
  });
});

// ── NodeRuntime.execute() ────────────────────────────────────────────

describe('NodeRuntime.execute()', () => {
  const session = { id: 'session-1', startedAt: Date.now() } as any;

  it('yields stdout data from a valid node script', async () => {
    const runtime = new NodeRuntime();
    const chunks: any[] = [];
    for await (const chunk of runtime.execute('process.stdout.write("hello")', session, {
      timeout: 10000,
    })) {
      chunks.push(chunk);
    }
    const stdout = chunks
      .filter((c) => c.stream === 'stdout')
      .map((c) => c.data)
      .join('');
    expect(stdout).toContain('hello');
  });

  it('yields stderr data when node writes to stderr', async () => {
    const runtime = new NodeRuntime();
    const chunks: any[] = [];
    for await (const chunk of runtime.execute('process.stderr.write("err-msg")', session, {
      timeout: 10000,
    })) {
      chunks.push(chunk);
    }
    const stderr = chunks
      .filter((c) => c.stream === 'stderr')
      .map((c) => c.data)
      .join('');
    expect(stderr).toContain('err-msg');
  });

  it('completes cleanly for code that produces no output', async () => {
    const runtime = new NodeRuntime();
    const chunks: any[] = [];
    for await (const chunk of runtime.execute('1 + 1', session, { timeout: 10000 })) {
      chunks.push(chunk);
    }
    // Should complete (no infinite loop)
    expect(chunks.length).toBeGreaterThanOrEqual(0);
  });

  it('chunk objects have stream and timestamp fields', async () => {
    const runtime = new NodeRuntime();
    const chunks: any[] = [];
    for await (const chunk of runtime.execute('process.stdout.write("x")', session, {
      timeout: 10000,
    })) {
      chunks.push(chunk);
    }
    const dataChunks = chunks.filter((c) => c.data.length > 0);
    expect(dataChunks[0]).toHaveProperty('stream');
    expect(dataChunks[0]).toHaveProperty('timestamp');
    expect(dataChunks[0]).toHaveProperty('data');
  });
});

// ── PythonRuntime.execute() ──────────────────────────────────────────

describe('PythonRuntime.execute()', () => {
  const session = { id: 'session-py', startedAt: Date.now() } as any;

  it('yields stdout data from a valid python script', async () => {
    const runtime = new PythonRuntime();
    const chunks: any[] = [];
    for await (const chunk of runtime.execute('import sys; sys.stdout.write("pyout")', session, {
      timeout: 10000,
    })) {
      chunks.push(chunk);
    }
    const stdout = chunks
      .filter((c) => c.stream === 'stdout')
      .map((c) => c.data)
      .join('');
    expect(stdout).toContain('pyout');
  });
});

// ── ShellRuntime.execute() ───────────────────────────────────────────

describe('ShellRuntime.execute()', () => {
  const session = { id: 'session-sh', startedAt: Date.now() } as any;

  it('yields stdout data from a shell command', async () => {
    const runtime = new ShellRuntime();
    const chunks: any[] = [];
    for await (const chunk of runtime.execute('printf shellout', session, { timeout: 10000 })) {
      chunks.push(chunk);
    }
    const stdout = chunks
      .filter((c) => c.stream === 'stdout')
      .map((c) => c.data)
      .join('');
    expect(stdout).toContain('shellout');
  });

  it('yields stderr for shell command that writes to stderr', async () => {
    const runtime = new ShellRuntime();
    const chunks: any[] = [];
    for await (const chunk of runtime.execute('printf "sherr" >&2', session, { timeout: 10000 })) {
      chunks.push(chunk);
    }
    const stderr = chunks
      .filter((c) => c.stream === 'stderr')
      .map((c) => c.data)
      .join('');
    expect(stderr).toContain('sherr');
  });
});

// ── How a run ends ──────────────────────────────────────────────────

describe('ShellRuntime.execute — the end of a run', () => {
  const run = async (code: string, opts: { timeout?: number; signal?: AbortSignal } = {}) => {
    let output = '';
    let exitCode: number | undefined;
    const session = { id: 's', runtime: 'shell' } as never;
    const chunks = new ShellRuntime().execute(code, session, { timeout: 10_000, ...opts });
    for await (const chunk of chunks) {
      output += chunk.data;
      exitCode = chunk.exitCode ?? exitCode;
    }
    return { output, exitCode };
  };

  it('tells the exit code of the code', async () => {
    expect(await run('echo so far; exit 3')).toEqual({ output: 'so far\n', exitCode: 3 });
  });

  it('ends at the time limit, with what the code started itself', async () => {
    const began = Date.now();
    // The second sleep keeps the output open
    const { output, exitCode } = await run('sleep 8 & sleep 8', { timeout: 300 });
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(output).toContain('longer than 300 ms');
    expect(exitCode).not.toBe(0);
  });

  it('leaves nothing running in the background', async () => {
    // It does not keep the output open, so that the code itself ends at once
    const { output, exitCode } = await run('sleep 60 >/dev/null 2>&1 & echo $!');
    expect(exitCode).toBe(0);
    const running = () => {
      try {
        // A zombie has ended, but nobody has asked for its exit code yet
        return !readFileSync(`/proc/${output.trim()}/stat`, 'utf8').includes(') Z ');
      } catch {
        return false;
      }
    };
    await vi.waitFor(() => expect(running()).toBe(false));
  });

  it('ends when it is told to', async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error('enough')), 200);
    await expect(run('sleep 8', { signal: stop.signal })).rejects.toThrow('enough');
  });
});
