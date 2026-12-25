/**
 * Runs a training script in a Docker container of its own. Uses the `docker` command, so that
 * no Docker client is needed as a dependency.
 */

import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** How much of what the container printed last goes into the message of a failed job. */
const OUTPUT_TAIL_CHARS = 1_000;

export interface TrainingContainerSpec {
  name: string;
  image: string;
  /** The value of `--gpus`. */
  gpus: string;
  /** Directory of this machine that the container sees as /workspace. */
  workspace: string;
  /** What else it may read: files and directories of this machine, and where it finds them. */
  inputs?: { source: string; target: string }[];
  /** Gets the output of the container. Not in the workspace, where the container could replace it. */
  logPath: string;
}

export interface TrainingContainer {
  /** Resolves when it has ended, with what went wrong or null. */
  ended: Promise<string | null>;
  stop(): Promise<void>;
}

/** Resolves once Docker is at work, which may first download the image. Rejects without Docker. */
export async function startContainer(spec: TrainingContainerSpec): Promise<TrainingContainer> {
  const log = openSync(spec.logPath, 'w', 0o600);
  const child = spawn(
    'docker',
    [
      'run',
      '--rm',
      '--name',
      spec.name,
      '--gpus',
      spec.gpus,
      ...mount(spec.workspace, '/workspace'),
      ...(spec.inputs ?? []).flatMap(({ source, target }) => mount(source, target, true)),
      spec.image,
    ],
    { detached: true, stdio: ['ignore', log, log] }
  );
  // `docker run` ends with the exit code of the container, or its own if there is no container
  const ended = new Promise<string | null>((resolve) => {
    child.once('exit', (code) => {
      resolve(code === 0 ? null : failure(code, spec.logPath));
    });
  });
  try {
    await once(child, 'spawn');
  } catch (err) {
    throw new Error(`Docker cannot be started: ${(err as Error).message}`, { cause: err });
  } finally {
    closeSync(log);
  }
  // The training goes on when the gateway ends
  child.unref();
  return {
    ended,
    stop: async () => {
      if (await stopContainer(spec.name)) return;
      // There is no container yet while Docker downloads the image, unless it was made just now
      child.kill();
      await stopContainer(spec.name);
    },
  };
}

/** Whether there was a container of that name to stop. */
export async function stopContainer(name: string): Promise<boolean> {
  try {
    await run('docker', ['stop', name]);
    return true;
  } catch {
    return false;
  }
}

function mount(source: string, target: string, readonly = false): string[] {
  // The value is a line of CSV, and a path may hold a comma
  const fields = [`"source=${source.replaceAll('"', '""')}"`, `"target=${target}"`];
  return ['--mount', ['type=bind', ...fields, ...(readonly ? ['readonly'] : [])].join(',')];
}

function failure(exitCode: number | null, logPath: string): string {
  let output = '';
  try {
    output = readFileSync(logPath, 'utf8').trim().slice(-OUTPUT_TAIL_CHARS);
  } catch {
    // Nothing to add then
  }
  return `Container exited with code ${exitCode ?? -1}${output && `: ${output}`}`;
}
