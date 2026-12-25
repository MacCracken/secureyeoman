/**
 * Runtime Adapters — Spawn child processes for code execution.
 *
 * Each adapter wraps a specific interpreter (Node.js, Python, shell) and
 * yields OutputChunk objects from stdout/stderr while respecting timeouts.
 */

import { spawn } from 'node:child_process';
import type { RuntimeType, ExecutionSession, OutputChunk } from './types.js';

interface RunOptions {
  timeout: number;
  signal?: AbortSignal;
}

export interface RuntimeAdapter {
  name: RuntimeType;
  execute(code: string, session: ExecutionSession, opts: RunOptions): AsyncIterable<OutputChunk>;
  validateCode(code: string): { valid: boolean; errors: string[] };
  cleanup(session: ExecutionSession): Promise<void>;
}

// ─── Shared helpers ─────────────────────────────────────────────────

async function* spawnAndStream(
  command: string,
  args: string[],
  { timeout, signal }: RunOptions
): AsyncIterable<OutputChunk> {
  // Restricted environment — strip sensitive vars to prevent exfiltration
  const safeEnv: Record<string, string> = {};
  const ALLOWED_ENV_PREFIXES = ['PATH', 'HOME', 'USER', 'LANG', 'LC_', 'TERM', 'TZ', 'TMPDIR'];
  for (const [k, v] of Object.entries(process.env)) {
    if (v && ALLOWED_ENV_PREFIXES.some((p) => k.startsWith(p))) {
      safeEnv[k] = v;
    }
  }

  signal?.throwIfAborted();
  const child = spawn(command, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: safeEnv,
    // A process group of its own: what the code starts itself has to end with it, or it would
    // go on after the time limit and keep the output open.
    detached: true,
  });

  // Collect chunks in a buffer that the consumer will drain via the async iterator.
  const chunks: OutputChunk[] = [];
  let ended = false;
  let gone = false;
  let resolveWait: (() => void) | null = null;

  const enqueue = (stream: OutputChunk['stream'], data: string, exitCode?: number) => {
    if (exitCode !== undefined) ended = true;
    chunks.push({ stream, data, timestamp: Date.now(), exitCode });
    resolveWait?.();
    resolveWait = null;
  };

  const kill = () => {
    if (gone || child.pid === undefined) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // All of it has ended
    }
  };
  const timer = setTimeout(() => {
    enqueue('stderr', `\nStopped: the code ran longer than ${timeout} ms\n`);
    kill();
  }, timeout);
  signal?.addEventListener('abort', kill, { once: true });

  child.stdout.on('data', (data: Buffer) => {
    enqueue('stdout', data.toString());
  });
  child.stderr.on('data', (data: Buffer) => {
    enqueue('stderr', data.toString());
  });
  child.on('close', (exitCode) => {
    // What the code has left running in the background would have no time limit any more
    kill();
    gone = true;
    if (!ended) enqueue('stdout', '', exitCode ?? 1);
  });
  child.on('error', (err) => {
    if (!ended) enqueue('stderr', err.message, 1);
  });

  try {
    while (true) {
      const chunk = chunks.shift();
      if (chunk) {
        yield chunk;
        if (chunk.exitCode !== undefined) break;
      } else {
        await new Promise<void>((resolve) => {
          resolveWait = resolve;
        });
      }
    }
    signal?.throwIfAborted();
  } finally {
    // Also when the consumer has had enough of the output
    clearTimeout(timer);
    signal?.removeEventListener('abort', kill);
    kill();
  }
}

// ─── Dangerous pattern lists ────────────────────────────────────────

const NODE_DANGEROUS = [
  /\brequire\s*\(\s*['"]child_process['"]\s*\)/,
  /\bimport\s*\(\s*['"]child_process['"]\s*\)/,
  /\brequire\s*\(\s*['"]node:child_process['"]\s*\)/,
  /\bimport\s*\(\s*['"]node:child_process['"]\s*\)/,
  /\bprocess\.exit\b/,
  /\bprocess\.mainModule\b/,
  /\bexecSync\b/,
  /\bspawnSync\b/,
  /\bfs\s*\.\s*(?:rm|rmdir|unlink|writeFile)Sync\b/,
  /\brequire\s*\(\s*['"]node:fs['"]\s*\)/,
  /\bimport\s*\(\s*['"]node:fs['"]\s*\)/,
  // Reverse shell / network exfil
  /\brequire\s*\(\s*['"](?:node:)?net['"]\s*\)/,
  /\bnew\s+net\.Socket\b/,
  /\brequire\s*\(\s*['"](?:node:)?dgram['"]\s*\)/,
  /\bchild_process\b/,
  /\bglobalThis\s*\[\s*['"]process['"]\]/,
];

const PYTHON_DANGEROUS = [
  /\bos\.system\b/,
  /\bsubprocess\b/,
  /\b__import__\b/,
  /\beval\s*\(/,
  /\bexec\s*\(/,
  /\bshutil\.rmtree\b/,
  // Reverse shell patterns
  /\bsocket\.socket\b/,
  /\bsocket\.connect\b/,
  /\bpty\.spawn\b/,
  /\bos\.dup2\b/,
  /\bos\.popen\b/,
  /\bos\.exec[lv](?:p|pe|e)?\b/,
  /\bcommands\.getoutput\b/,
  /\breverse.*shell/i,
  // Encoding evasion
  /\bbase64\.b64decode\b/,
  /\bcodecs\.decode\b.*rot/,
  /\bchr\s*\(\s*\d+\s*\).*chr\s*\(\s*\d+\s*\)/,
];

const SHELL_DANGEROUS = [
  /\brm\s+-rf\s+\//,
  /\brm\s+-rf\s+~/,
  /\bmkfs\b/,
  /\bdd\s+if=/,
  /:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;/, // fork bomb
  /\b>\s*\/dev\/sd/,
  /\bcurl\b.*\|\s*(?:sh|bash|zsh)\b/, // pipe to shell
  /\bwget\b.*\|\s*(?:sh|bash|zsh)\b/,
  /\bchmod\s+[0-7]*s/, // setuid
  /\bnc\s+-[el]/, // netcat listener
  // Reverse shell patterns
  /\/dev\/tcp\//, // bash /dev/tcp reverse shell
  /\bmkfifo\b/, // named pipe for reverse shell
  /\bncat\b.*-[el]/, // ncat listener
  /\bsocat\b/, // socat bidirectional relay
  /\btelnet\b.*\|.*(?:sh|bash)\b/, // telnet pipe to shell
  /\bpython[23]?\s+-c\s+.*(?:socket|pty)\b/, // python one-liner reverse shell
  /\bperl\s+-e\s+.*socket\b/, // perl reverse shell
  /\bruby\s+-e\s+.*(?:TCPSocket|socket)\b/, // ruby reverse shell
  /\bphp\s+-r\s+.*fsockopen\b/, // php reverse shell
  /\blua\s+-e\s+.*socket\b/, // lua reverse shell
  /\bexec\s+\d+<>\/dev\/tcp\b/, // fd redirect reverse shell
  /\bbash\s+-i\s+>&?\s*\/dev\/tcp\b/, // interactive bash reverse shell
  /0<&\d+;exec\s/, // fd juggling shell
  // Encoding evasion
  /\$'\x5c[xX][0-9a-fA-F]/, // $'\x41' hex escape
  /\bbase64\s+-d\b/, // base64 decode to exec
  /\bxxd\s+-r\b/, // hex decode
  /\beval\b.*\$\(/, // eval with command substitution
  /\beval\b.*`/, // eval with backtick substitution
];

// ─── Node Runtime ───────────────────────────────────────────────────

export class NodeRuntime implements RuntimeAdapter {
  name: RuntimeType = 'node';

  execute(code: string, _session: ExecutionSession, opts: RunOptions): AsyncIterable<OutputChunk> {
    return spawnAndStream('node', ['-e', code], opts);
  }

  validateCode(code: string): { valid: boolean; errors: string[] } {
    const errors: string[] = [];
    for (const pattern of NODE_DANGEROUS) {
      if (pattern.test(code)) {
        errors.push(`Potentially dangerous pattern detected: ${pattern.source}`);
      }
    }
    return { valid: errors.length === 0, errors };
  }

  async cleanup(_session: ExecutionSession): Promise<void> {
    // No-op for now
  }
}

// ─── Python Runtime ─────────────────────────────────────────────────

export class PythonRuntime implements RuntimeAdapter {
  name: RuntimeType = 'python';

  execute(code: string, _session: ExecutionSession, opts: RunOptions): AsyncIterable<OutputChunk> {
    return spawnAndStream('python3', ['-c', code], opts);
  }

  validateCode(code: string): { valid: boolean; errors: string[] } {
    const errors: string[] = [];
    for (const pattern of PYTHON_DANGEROUS) {
      if (pattern.test(code)) {
        errors.push(`Potentially dangerous pattern detected: ${pattern.source}`);
      }
    }
    return { valid: errors.length === 0, errors };
  }

  async cleanup(_session: ExecutionSession): Promise<void> {
    // No-op for now
  }
}

// ─── Shell Runtime ──────────────────────────────────────────────────

export class ShellRuntime implements RuntimeAdapter {
  name: RuntimeType = 'shell';

  execute(code: string, _session: ExecutionSession, opts: RunOptions): AsyncIterable<OutputChunk> {
    return spawnAndStream('sh', ['-c', code], opts);
  }

  validateCode(code: string): { valid: boolean; errors: string[] } {
    const errors: string[] = [];
    for (const pattern of SHELL_DANGEROUS) {
      if (pattern.test(code)) {
        errors.push(`Potentially dangerous pattern detected: ${pattern.source}`);
      }
    }
    return { valid: errors.length === 0, errors };
  }

  async cleanup(_session: ExecutionSession): Promise<void> {
    // No-op for now
  }
}
