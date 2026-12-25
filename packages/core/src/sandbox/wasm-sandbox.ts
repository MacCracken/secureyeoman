/**
 * WasmSandbox — runs a task in a V8 isolate of its own (`isolated-vm`).
 *
 * The technology is called "wasm" for its place in the configuration; the isolate gives what a
 * WebAssembly runtime would: memory of its own, a memory and a time limit, and no access to
 * Node.js, files, network or environment. A task has the JavaScript language, `setTimeout` and
 * a `console` that prints nowhere.
 *
 * The isolate lives in a process of its own: V8 ends the whole process when a task asks for too
 * large an array, which is not to be the gateway.
 *
 * `node:vm` cannot stand in for it: every object of the gateway that reaches such a context
 * leads back to the gateway's globals. Where the native module is missing (it is optional, and
 * the released binaries do not have it) a task is refused.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildTaskScript,
  hostInterpreter,
  OUTER_SCOPE_HINT,
  refused,
  runTaskProcess,
  taskEnvironment,
  treeMemoryMb,
} from './task-process.js';
import type { Sandbox, SandboxCapabilities, SandboxOptions, SandboxResult } from './types.js';

export interface WasmSandboxOptions {
  /** Maximum memory in pages (64KB each). Default: 256 (16MB). */
  maxMemoryPages?: number;
  /** Maximum execution time in ms. Default: 30000. */
  maxExecutionMs?: number;
}

let installed: boolean | undefined;

function isInstalled(): boolean {
  if (installed === undefined) {
    try {
      createRequire(import.meta.url)('isolated-vm');
      installed = true;
    } catch {
      installed = false;
    }
  }
  return installed;
}

/** The smallest limit that isolated-vm accepts. */
const MIN_MEMORY_MB = 8;
/** What the process needs beside the isolate. */
const PROCESS_OVERHEAD_MB = 128;

/** The task with what it has beside the language. */
function buildIsolateScript(fn: () => Promise<unknown>): string {
  return `
// The memory of a WebAssembly module does not count towards the limit of the isolate
delete globalThis.WebAssembly;
globalThis.console = Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map((n) => [n, () => {}]));
{
  const sleep = globalThis.__sleep;
  delete globalThis.__sleep;
  const pending = new Set();
  let last = 0;
  globalThis.setTimeout = (callback, ms = 0, ...args) => {
    const id = ++last;
    pending.add(id);
    sleep.apply(undefined, [Number(ms)], { result: { promise: true } }).then(() => {
      if (pending.delete(id)) callback(...args);
    });
    return id;
  };
  globalThis.clearTimeout = (id) => { pending.delete(id); };
}
(async () => {
  try {
    const fn = (
${fn.toString()}
    );
    return JSON.stringify({ success: true, result: await fn() });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return JSON.stringify({
      success: false,
      error: err instanceof ReferenceError ? message + ${JSON.stringify(OUTER_SCOPE_HINT)} : message,
    });
  }
})();
`;
}

/**
 * What the process around the isolate does. Only text and numbers cross the border, so none of
 * its objects gets into the isolate.
 */
function buildHostSource(fn: () => Promise<unknown>, memoryLimitMb: number): string {
  return `async () => {
    const { createRequire } = await import('node:module');
    const ivm = createRequire(${JSON.stringify(import.meta.url)})('isolated-vm');
    const isolate = new ivm.Isolate({ memoryLimit: ${memoryLimitMb} });
    const context = await isolate.createContext();
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms || 0, 2 ** 31 - 1)));
    await context.global.set('__sleep', new ivm.Reference(sleep));
    const script = await isolate.compileScript(${JSON.stringify(buildIsolateScript(fn))});
    const outcome = JSON.parse(await script.run(context, { promise: true }));
    if (!outcome.success) throw outcome.error;
    return outcome.result;
  }`;
}

export class WasmSandbox implements Sandbox {
  private readonly opts: WasmSandboxOptions;

  constructor(opts?: WasmSandboxOptions) {
    this.opts = opts ?? {};
  }

  isAvailable(): boolean {
    return isInstalled();
  }

  getCapabilities(): SandboxCapabilities {
    return {
      landlock: false,
      seccomp: false,
      namespaces: false,
      rlimits: false,
      platform:
        process.platform === 'linux'
          ? 'linux'
          : process.platform === 'darwin'
            ? 'darwin'
            : process.platform === 'win32'
              ? 'win32'
              : 'other',
      wasm: this.isAvailable(),
    } as SandboxCapabilities & { wasm: boolean };
  }

  async run<T>(fn: () => Promise<T>, opts?: SandboxOptions): Promise<SandboxResult<T>> {
    if (!isInstalled()) {
      return refused('the isolate sandbox', 'the module isolated-vm is not installed');
    }
    const memoryMb = Math.max(
      MIN_MEMORY_MB,
      opts?.resources?.maxMemoryMb ?? ((this.opts.maxMemoryPages ?? 256) * 64) / 1024
    );
    const interpreter = hostInterpreter();
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'sy-wasm-'));
    const cleanUp = () => {
      rmSync(cwd, { recursive: true, force: true });
    };
    try {
      const result = await runTaskProcess<T>({
        technology: 'WASM sandbox',
        command: interpreter.path,
        args: ['--input-type=module', '-'],
        input: buildTaskScript(buildHostSource(fn, memoryMb)),
        cwd,
        env: taskEnvironment(interpreter.env),
        timeoutMs: opts?.timeoutMs ?? this.opts.maxExecutionMs ?? 30000,
        // The isolate notices only after an allocation that it was too large
        watch: (pid) =>
          treeMemoryMb(pid) > memoryMb + PROCESS_OVERHEAD_MB
            ? `it used more than ${memoryMb} MB of memory`
            : null,
        onGatewayExit: cleanUp,
      });
      if (result.error?.message.includes('memory limit')) {
        const description = result.error.message;
        result.violations.push({ type: 'resource', description, timestamp: Date.now() });
      }
      return result;
    } finally {
      cleanUp();
    }
  }
}
