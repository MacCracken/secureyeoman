/** A stand-in for the terminal, for tests of the full-screen commands. */

import { PassThrough } from 'node:stream';

const realStdin = process.stdin;
const realStdout = process.stdout;

/** Replaces the terminal; returns the keyboard and what is written to the screen. */
export function fakeTerminal(isTTY = { stdin: true, stdout: true }): {
  keys: PassThrough;
  screen: { text: string };
} {
  const keys = Object.assign(new PassThrough(), {
    isTTY: isTTY.stdin,
    setRawMode: () => undefined,
  });
  const screen = { text: '' };
  const out = Object.assign(new PassThrough(), {
    isTTY: isTTY.stdout,
    rows: 40,
    columns: 200,
    write: (chunk: string) => {
      // Without the colors.
      screen.text += chunk.replace(/\x1b\[\d+m/g, '');
      return true;
    },
  });
  Object.defineProperty(process, 'stdin', { value: keys, configurable: true });
  Object.defineProperty(process, 'stdout', { value: out, configurable: true });
  return { keys, screen };
}

export function restoreTerminal(): void {
  Object.defineProperty(process, 'stdin', { value: realStdin, configurable: true });
  Object.defineProperty(process, 'stdout', { value: realStdout, configurable: true });
}
