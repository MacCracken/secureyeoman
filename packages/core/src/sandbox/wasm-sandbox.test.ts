import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WasmSandbox } from './wasm-sandbox.js';

const require = createRequire(import.meta.url);
const installed = (() => {
  try {
    require('isolated-vm');
    return true;
  } catch {
    return false;
  }
})();

/** A task whose source is the given text. */
const task = (source: string) =>
  Object.assign(async () => undefined as unknown, { toString: () => source });

describe('without isolated-vm', () => {
  afterEach(() => {
    vi.doUnmock('node:module');
    vi.resetModules();
  });

  it('refuses the task instead of running it in a context that does not confine it', async () => {
    vi.resetModules();
    vi.doMock('node:module', () => ({
      createRequire: () => () => {
        throw new Error('Cannot find module');
      },
    }));
    const { WasmSandbox: Sandbox } = await import('./wasm-sandbox.js');
    const sandbox = new Sandbox();
    const fn = vi.fn(async () => 'ran in the gateway');
    const result = await sandbox.run(fn);
    expect(sandbox.isAvailable()).toBe(false);
    expect(fn).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain('isolated-vm');
  });
});

// isolated-vm is optional: it is missing where its native module could not be built
describe.runIf(installed)('WasmSandbox', () => {
  describe('getCapabilities', () => {
    it('reports wasm capability', () => {
      const sandbox = new WasmSandbox();
      const caps = sandbox.getCapabilities();
      expect((caps as any).wasm).toBe(true);
      expect(caps.landlock).toBe(false);
      expect(caps.seccomp).toBe(false);
    });

    it('reports correct platform', () => {
      const sandbox = new WasmSandbox();
      const caps = sandbox.getCapabilities();
      expect(['linux', 'darwin', 'win32', 'other']).toContain(caps.platform);
    });
  });

  describe('run', () => {
    it('executes a simple synchronous-returning function', async () => {
      const sandbox = new WasmSandbox();
      const result = await sandbox.run(async () => 42);
      expect(result.success).toBe(true);
      expect(result.result).toBe(42);
      expect(result.violations).toHaveLength(0);
    });

    it('executes a function returning a string', async () => {
      const sandbox = new WasmSandbox();
      const result = await sandbox.run(async () => 'hello world');
      expect(result.success).toBe(true);
      expect(result.result).toBe('hello world');
    });

    it('executes a function returning an object', async () => {
      const sandbox = new WasmSandbox();
      const result = await sandbox.run(async () => ({ key: 'value', num: 123 }));
      expect(result.success).toBe(true);
      expect(result.result).toEqual({ key: 'value', num: 123 });
    });

    it('executes a function returning an array', async () => {
      const sandbox = new WasmSandbox();
      const result = await sandbox.run(async () => [1, 2, 3]);
      expect(result.success).toBe(true);
      expect(result.result).toEqual([1, 2, 3]);
    });

    it('handles function errors gracefully', async () => {
      const sandbox = new WasmSandbox();
      const result = await sandbox.run(async () => {
        throw new Error('sandbox error');
      });
      expect(result.success).toBe(false);
      expect(result.error?.message).toBe('sandbox error');
    });

    it('tracks resource usage', async () => {
      const sandbox = new WasmSandbox();
      const result = await sandbox.run(async () => 1);
      expect(result.resourceUsage).toBeDefined();
      expect(result.resourceUsage!.cpuTimeMs).toBeGreaterThanOrEqual(0);
    });

    it('respects timeout', async () => {
      const sandbox = new WasmSandbox({ maxExecutionMs: 100 });
      const result = await sandbox.run(
        async () => {
          // Infinite loop that should be caught by timeout
          let i = 0;
          while (true) i++;
          return i;
        },
        { timeoutMs: 100 }
      );
      expect(result.success).toBe(false);
    });

    it.each([
      [`setTimeout.constructor('return process')()`],
      [`globalThis.constructor.constructor('return process')()`],
      [`console.log.constructor('return process')()`],
      [`import('node:fs').catch((e) => e.constructor.constructor('return process')())`],
    ])('gives no way to the gateway: %s', async (way) => {
      vi.stubEnv('SECUREYEOMAN_TEST_SECRET', 'do-not-tell');
      const result = await new WasmSandbox().run(
        task(`async () => (await ${way}).env.SECUREYEOMAN_TEST_SECRET`)
      );
      vi.unstubAllEnvs();
      expect(result.success).toBe(false);
      expect(result.result).toBeUndefined();
    });

    it.each([
      ['loops after an await', 'async () => { await null; for (;;); }'],
      [
        'waits for something that never comes',
        'async () => new Promise((resolve) => setTimeout(resolve, 1e9))',
      ],
    ])('ends a task that %s, and the gateway goes on meanwhile', async (_what, source) => {
      let ticks = 0;
      const ticker = setInterval(() => ticks++, 20);
      const result = await new WasmSandbox().run(task(source), { timeoutMs: 300 });
      clearInterval(ticker);
      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('timed out after 300ms');
      expect(ticks).toBeGreaterThan(3);
    });

    it('ends a task that uses more memory than allowed', async () => {
      const result = await new WasmSandbox().run(
        task('async () => { const all = []; for (;;) all.push(new Array(1e5).fill(1.5)); }'),
        { resources: { maxMemoryMb: 32 } }
      );
      expect(result.success).toBe(false);
      expect(result.violations).toMatchObject([{ type: 'resource' }]);
    });

    it('outlives a task that makes V8 give up', async () => {
      const tmp = mkdtempSync(path.join(os.tmpdir(), 'sy-wasm-test-'));
      vi.stubEnv('TMPDIR', tmp);
      const result = await new WasmSandbox().run(
        task(`async () => 'x'.repeat(2 ** 27 + 100).split('').length`),
        { resources: { maxMemoryMb: 512 } }
      );
      expect(result.success).toBe(false);
      // Not even the dump of the memory that the system may write
      expect(readdirSync(tmp)).toEqual([]);
      vi.unstubAllEnvs();
      rmSync(tmp, { recursive: true, force: true });
    });

    it('offers no memory that the limit does not count', async () => {
      const result = await new WasmSandbox().run(
        task('async () => new WebAssembly.Memory({ initial: 60000 }).buffer.byteLength'),
        { resources: { maxMemoryMb: 32 } }
      );
      expect(result.success).toBe(false);
    });

    it('has timers', async () => {
      const result = await new WasmSandbox().run(async () => {
        const seen: string[] = [];
        clearTimeout(setTimeout(() => seen.push('cleared'), 1));
        await new Promise((resolve) => setTimeout(resolve, 30));
        return seen;
      });
      expect(result.result).toEqual([]);
    });

    it('uses Math and JSON inside sandbox', async () => {
      const sandbox = new WasmSandbox();
      const result = await sandbox.run(async () => {
        const val = Math.max(1, 2, 3);
        return JSON.parse(JSON.stringify({ max: val }));
      });
      expect(result.success).toBe(true);
      expect(result.result).toEqual({ max: 3 });
    });

    it('uses Date inside sandbox', async () => {
      const sandbox = new WasmSandbox();
      const result = await sandbox.run(async () => {
        return typeof Date.now() === 'number';
      });
      expect(result.success).toBe(true);
      expect(result.result).toBe(true);
    });

    it('uses Map and Set inside sandbox', async () => {
      const sandbox = new WasmSandbox();
      const result = await sandbox.run(async () => {
        const m = new Map([['a', 1]]);
        const s = new Set([1, 2, 3]);
        return { mapSize: m.size, setSize: s.size };
      });
      expect(result.success).toBe(true);
      expect(result.result).toEqual({ mapSize: 1, setSize: 3 });
    });

    it('blocks access to process', async () => {
      const sandbox = new WasmSandbox();
      const result = await sandbox.run(async () => {
        return (globalThis as any).process?.env?.HOME ?? 'blocked';
      });
      // process should not be available in the sandbox
      expect(result.success).toBe(true);
      expect(result.result).toBe('blocked');
    });

    it('blocks access to require', async () => {
      const sandbox = new WasmSandbox();
      const result = await sandbox.run(async () => {
        try {
          const r = (globalThis as any).require;
          if (!r) return 'blocked';
          return 'allowed';
        } catch {
          return 'blocked';
        }
      });
      expect(result.success).toBe(true);
      expect(result.result).toBe('blocked');
    });

    it('produces timeout violation in violations array', async () => {
      const sandbox = new WasmSandbox();
      const result = await sandbox.run(
        async () => {
          while (true) {
            /* infinite loop */
          }
        },
        { timeoutMs: 50 }
      );
      expect(result.success).toBe(false);
      expect(result.violations.some((v) => v.type === 'resource')).toBe(true);
    });

    it('returns correct result type for null', async () => {
      const sandbox = new WasmSandbox();
      const result = await sandbox.run(async () => null);
      expect(result.success).toBe(true);
      expect(result.result).toBeNull();
    });

    it('returns correct result type for undefined', async () => {
      const sandbox = new WasmSandbox();
      const result = await sandbox.run(async () => undefined);
      expect(result.success).toBe(true);
      expect(result.result).toBeUndefined();
    });

    it('handles non-Error throws', async () => {
      const sandbox = new WasmSandbox();
      const result = await sandbox.run(async () => {
        throw 'string error';
      });
      expect(result.success).toBe(false);
      expect(result.error?.message).toBe('string error');
    });
  });
});
