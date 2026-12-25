/**
 * CLI Utilities — Flag parsing, formatting, color output, and HTTP helpers.
 */

import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import type { Personality } from '@secureyeoman/shared';

// ─── ANSI Color Support ──────────────────────────────────────────────────────

const ANSI_RESET = '\x1b[0m';
const ANSI_BOLD = '\x1b[1m';
const ANSI_DIM = '\x1b[2m';
const ANSI_RED = '\x1b[31m';
const ANSI_GREEN = '\x1b[32m';
const ANSI_YELLOW = '\x1b[33m';
const ANSI_CYAN = '\x1b[36m';

/** Returns true when the stream is a terminal. */
export function isTerminal(stream: NodeJS.WritableStream): boolean {
  return 'isTTY' in stream && stream.isTTY === true;
}

/** Returns true when the stream supports ANSI colors and NO_COLOR is unset. */
function isTTYStream(stream: NodeJS.WritableStream): boolean {
  return !process.env.NO_COLOR && isTerminal(stream);
}

/**
 * Returns color helper functions bound to the given output stream.
 * All helpers are no-ops (return plain text) when the stream is not a TTY
 * or when the `NO_COLOR` environment variable is set.
 */
export function colorContext(stream: NodeJS.WritableStream) {
  const enabled = isTTYStream(stream);
  const wrap = (code: string) => (text: string) => (enabled ? `${code}${text}${ANSI_RESET}` : text);
  return {
    green: wrap(ANSI_GREEN),
    red: wrap(ANSI_RED),
    yellow: wrap(ANSI_YELLOW),
    dim: wrap(ANSI_DIM),
    bold: wrap(ANSI_BOLD),
    cyan: wrap(ANSI_CYAN),
  };
}

// ─── Progress Spinner ────────────────────────────────────────────────────────

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/**
 * Minimal TTY spinner for long-running CLI operations.
 *
 * On non-TTY streams the spinner degrades gracefully: `start()` is silent
 * and `stop()` prints a single summary line. This means pipes and CI logs
 * never receive control characters.
 */
export class Spinner {
  private frame = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly stream: NodeJS.WritableStream;
  private readonly tty: boolean;
  private running = false;

  constructor(stream: NodeJS.WritableStream) {
    this.stream = stream;
    this.tty = isTTYStream(stream);
  }

  start(message: string): void {
    if (!this.tty) return; // non-TTY: stay silent until stop()
    this.running = true;
    this.frame = 0;
    this.stream.write(`  ${SPINNER_FRAMES[0]!} ${message}`);
    this.timer = setInterval(() => {
      this.frame = (this.frame + 1) % SPINNER_FRAMES.length;
      this.stream.write(`\r  ${SPINNER_FRAMES[this.frame]!} ${message}`);
    }, 80);
    // A command that fails before stop() must still end.
    this.timer.unref();
  }

  stop(finalMessage: string, success = true): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    const mark = success ? '✓' : '✗';
    if (this.tty && this.running) {
      const color = success ? ANSI_GREEN : ANSI_RED;
      this.stream.write(`\r  ${color}${mark}${ANSI_RESET} ${finalMessage}\n`);
    } else {
      // non-TTY or spinner was never started on TTY
      this.stream.write(`  ${mark} ${finalMessage}\n`);
    }
    this.running = false;
  }
}

/** Extract a `--flag value` or `--flag=value` from argv, returning value and remaining args. */
export function extractFlag(
  argv: string[],
  flag: string,
  alias?: string
): { value: string | undefined; rest: string[] } {
  const rest: string[] = [];
  let value: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === `--${flag}` || (alias && arg === `-${alias}`)) && i + 1 < argv.length) {
      value = argv[++i];
    } else if (arg?.startsWith(`--${flag}=`)) {
      value = arg.slice(flag.length + 3);
    } else if (arg !== undefined) {
      rest.push(arg);
    }
  }
  return { value, rest };
}

/** Extract a boolean --flag from argv. */
export function extractBoolFlag(
  argv: string[],
  flag: string,
  alias?: string
): { value: boolean; rest: string[] } {
  const rest: string[] = [];
  let value = false;
  for (const arg of argv) {
    if (arg === `--${flag}` || (alias && arg === `-${alias}`)) {
      value = true;
    } else {
      rest.push(arg);
    }
  }
  return { value, rest };
}

/** Format milliseconds as human-readable uptime. */
export function formatUptime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;

  const parts: string[] = [];
  if (h > 0) parts.push(`${String(h)}h`);
  if (m > 0 || h > 0) parts.push(`${String(m)}m`);
  parts.push(`${String(s)}s`);
  return parts.join(' ');
}

/** A timestamp of the server as "2026-01-31 23:59:59" (UTC), or "n/a". */
export function formatTime(time: number | string | null | undefined): string {
  const date = new Date(time ?? Number.NaN);
  return Number.isNaN(date.getTime()) ? 'n/a' : date.toISOString().slice(0, 19).replace('T', ' ');
}

/** "3", or "50 of 320" when the server sent only a part of the list. */
export function formatCount(shown: number, total: number | undefined): string {
  return total !== undefined && total > shown ? `${shown} of ${total}` : String(shown);
}

/** Format rows as aligned columns. */
export function formatTable(rows: Record<string, string>[], columns?: string[]): string {
  if (rows.length === 0) return '(no results)';

  const cols = columns ?? Object.keys(rows[0]!);
  const widths = cols.map((col) => Math.max(col.length, ...rows.map((r) => (r[col] ?? '').length)));

  const header = cols.map((col, i) => col.toUpperCase().padEnd(widths[i]!)).join('  ');

  const separator = cols.map((_, i) => '─'.repeat(widths[i]!)).join('  ');
  const body = rows.map((row) =>
    cols.map((col, i) => (row[col] ?? '').padEnd(widths[i]!)).join('  ')
  );

  return [header, separator, ...body].join('\n');
}

/** Generate a random hex secret key. */
export function generateSecretKey(bytes = 32): string {
  return randomBytes(bytes).toString('hex');
}

/** Prompt the user for input via readline, returning default if empty. */
export function prompt(
  rl: import('node:readline').Interface,
  question: string,
  defaultValue?: string
): Promise<string> {
  const suffix = defaultValue ? ` (${defaultValue})` : '';
  return new Promise((resolve) => {
    rl.question(`${question}${suffix}: `, (answer) => {
      resolve(answer.trim() || defaultValue || '');
    });
  });
}

/** Reads one line from the terminal, without echo, or from a pipe; empty at the end of the input. */
export function readSecret(question: string, stderr: NodeJS.WritableStream): Promise<string> {
  if (process.stdin.isTTY) stderr.write(`${question}: `);
  const rl = createInterface({
    input: process.stdin,
    // Swallows the echo.
    output: new Writable({
      write: (_chunk, _encoding, done) => {
        done();
      },
    }),
    terminal: process.stdin.isTTY,
  });
  return new Promise((resolve) => {
    let secret = '';
    rl.once('line', (line) => {
      secret = line.trim();
      rl.close();
    });
    rl.once('close', () => {
      if (process.stdin.isTTY) stderr.write('\n');
      resolve(secret);
    });
  });
}

/** Prompt the user to pick from a numbered list of choices. */
export function promptChoice(
  rl: import('node:readline').Interface,
  question: string,
  choices: string[],
  defaultIndex = 0
): Promise<string> {
  return new Promise((resolve) => {
    const lines = choices.map(
      (c, i) => `  ${String(i + 1)}) ${c}${i === defaultIndex ? ' (default)' : ''}`
    );
    rl.question(`${question}\n${lines.join('\n')}\n  Choice: `, (answer) => {
      const idx = answer.trim() ? Number(answer.trim()) - 1 : defaultIndex;
      resolve(
        choices[idx >= 0 && idx < choices.length ? idx : defaultIndex] ?? choices[defaultIndex]!
      );
    });
  });
}

/**
 * Returns the base URL for SecureYeoman API calls.
 * Reads the SECUREYEOMAN_URL environment variable first, falling back to
 * the provided default (http://127.0.0.1:18789 if not specified).
 */
export function defaultBaseUrl(fallback = 'http://127.0.0.1:18789'): string {
  return process.env.SECUREYEOMAN_URL || fallback;
}

/**
 * Extract the common set of CLI flags (--url, --token, --json) from argv in a
 * single call, returning the resolved base URL, optional auth token, json flag,
 * and the remaining argv after all three flags have been consumed.
 *
 * The resolved baseUrl prefers --url, then SECUREYEOMAN_URL env var, then the
 * built-in fallback (http://127.0.0.1:18789). The token prefers --token, then the
 * SECUREYEOMAN_TOKEN env var, which other users cannot read in the process list.
 * Commands that do not use --token or --json simply ignore those fields in the
 * return value.
 */
export function extractCommonFlags(
  argv: string[],
  fallbackUrl = 'http://127.0.0.1:18789'
): { baseUrl: string; token: string | undefined; json: boolean; rest: string[] } {
  let rest = argv;
  const urlResult = extractFlag(rest, 'url');
  rest = urlResult.rest;
  const tokenResult = extractFlag(rest, 'token');
  rest = tokenResult.rest;
  const jsonResult = extractBoolFlag(rest, 'json');
  rest = jsonResult.rest;
  return {
    // Paths start with a slash, and "//api/…" is no route.
    baseUrl: (urlResult.value || defaultBaseUrl(fallbackUrl)).replace(/\/+$/, ''),
    token: tokenResult.value || process.env.SECUREYEOMAN_TOKEN || undefined,
    json: jsonResult.value,
    rest,
  };
}

/**
 * The header that carries `token`: a JWT goes into Authorization, but the server
 * looks for API keys, which start with "sck_", only in X-API-Key.
 */
export function authHeaders(token: string | undefined): Record<string, string> {
  if (!token) return {};
  return token.startsWith('sck_') ? { 'X-API-Key': token } : { Authorization: `Bearer ${token}` };
}

/** For requests that wait for a model or a program, which take longer than the others. */
export const LONG_TIMEOUT_MS = 300_000;

/** What fetch throws, for the user: it says "fetch failed", and hides the reason in the cause. */
export function connectionError(url: string, err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? (err.cause as NodeJS.ErrnoException | undefined) : undefined;
  if (cause?.message && cause.code !== 'ECONNREFUSED') {
    return new Error(`Cannot reach ${url}: ${cause.message}`, { cause: err });
  }
  if (msg.includes('ECONNREFUSED') || msg.includes('fetch failed')) {
    return new Error(`Connection refused: ${url} — is the server running?`, { cause: err });
  }
  return new Error(`HTTP request failed: ${msg}`, { cause: err });
}

/** Wrapper around fetch for CLI HTTP calls. */
export async function apiCall(
  baseUrl: string,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    token?: string;
    timeoutMs?: number;
  } = {}
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const url = `${baseUrl}${path}`;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...authHeaders(options.token),
  };

  // fetch gives a form its own content type.
  const form = options.body instanceof FormData ? options.body : undefined;
  if (options.body !== undefined && !form) {
    headers['Content-Type'] = 'application/json';
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      headers,
      body: form ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    });
  } catch (err: unknown) {
    throw connectionError(baseUrl, err);
  }

  let data: unknown;
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    data = await response.json();
  } else {
    data = await response.text();
  }

  return { ok: response.ok, status: response.status, data };
}

/** The object in an answer: the gateway sends `{ team }` where sy-core may send the team itself. */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- names the shape, as a cast would
export function unwrap<T>(data: unknown, key: string): T {
  const wrapped = typeof data === 'object' && data !== null && key in data;
  return (wrapped ? (data as Record<string, unknown>)[key] : data) as T;
}

/**
 * Why a request failed, for the user. The gateway puts the reason in `message`,
 * next to the name of the status in `error`; sy-core has the reason in `error`.
 */
export function apiErrorMessage(result: { status: number; data: unknown }): string {
  const { status, data } = result;
  const body = (typeof data === 'object' && data !== null ? data : { message: data }) as {
    message?: unknown;
    error?: unknown;
  };
  const reason = [body.message, body.error].find(
    (text) => typeof text === 'string' && text !== '' && !text.startsWith('<')
  );
  const http = `HTTP ${String(status)}`;
  const text = reason ? `${String(reason)} (${http})` : http;
  return status === 401 ? `${text}. Pass --token or set SECUREYEOMAN_TOKEN.` : text;
}

/** Finds a personality by name (in any case) or ID; throws when there is none. */
export async function findPersonality(
  baseUrl: string,
  token: string | undefined,
  nameOrId: string
): Promise<Personality> {
  for (let offset = 0; ;) {
    const path = `/api/v1/soul/personalities?limit=100&offset=${offset}`;
    const res = await apiCall(baseUrl, path, { token });
    if (!res.ok) throw new Error(`Failed to fetch personalities: ${apiErrorMessage(res)}`);
    const { personalities, total = 0 } = res.data as {
      personalities: Personality[];
      total?: number;
    };
    const match = personalities.find(
      (p) => p.id === nameOrId || p.name.toLowerCase() === nameOrId.toLowerCase()
    );
    if (match) return match;
    offset += personalities.length;
    if (personalities.length === 0 || offset >= total) {
      throw new Error(`Personality not found: ${nameOrId}`);
    }
  }
}

/**
 * Check an API response for a 402 enterprise license error and write a
 * human-readable message to stderr. Returns true if the error was handled.
 *
 * Usage:
 *   const result = await apiCall(baseUrl, path, opts);
 *   if (handleLicenseError(result, ctx.stderr)) return 1;
 */
export function handleLicenseError(
  result: { ok: boolean; status: number; data: unknown },
  stderr: NodeJS.WritableStream
): boolean {
  if (result.status !== 402) return false;
  const data = result.data as { error?: string; feature?: string };
  const feature = data.feature ? ` (feature: ${data.feature})` : '';
  stderr.write(
    `This command requires an Enterprise license${feature}.\n` +
      'Run `secureyeoman license status` to check your current tier.\n'
  );
  return true;
}
