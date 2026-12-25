/**
 * Where training files may be written.
 *
 * A request names the file of a distillation job and the directory of a
 * curated dataset. Both have to lie in one directory: whoever may train models
 * may not therefore write any file that the server's user can write.
 */

import { join, resolve, sep } from 'node:path';

export class OutputPathError extends Error {}

/** Where the workflow step `data_curation` writes its datasets. */
export const CURATED_DATASETS_DIR = '/tmp/secureyeoman-datasets';

/** `SECUREYEOMAN_TRAINING_DIR`, or `training` in the data directory. */
export function trainingDir(dataDir: string): string {
  return resolve(process.env.SECUREYEOMAN_TRAINING_DIR?.trim() || join(dataDir, 'training'));
}

/** `requested` as an absolute path in `root`; a relative one starts there. */
export function pathInside(root: string, requested: string): string {
  const base = resolve(root);
  const path = resolve(base, requested);
  if (path !== base && !path.startsWith(base + sep)) {
    throw new OutputPathError(`The path must lie in ${base}, or be relative to it: ${requested}`);
  }
  return path;
}
