/**
 * Where on the host the editor may work: its terminal, its search and its replace.
 */

import { realpathSync } from 'node:fs';
import { parse, resolve, sep } from 'node:path';

const SENSITIVE_FOLDERS = ['/etc', '/root', '/boot', '/proc', '/sys', '/dev'];
const WORKSPACE_FOLDERS = ['/home', '/tmp', '/var/tmp'];

/** The root counts as itself only: a server started in it would have the whole host allowed. */
function isInside(folder: string, path: string): boolean {
  return path === folder || path.startsWith(folder + sep);
}

/** Where a path leads once its links are followed; the path itself if nothing is there. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Whether a path is in one of the folders that may be worked in, also behind its links. */
export function isWorkspacePath(path: string): boolean {
  const folders = [process.cwd(), ...WORKSPACE_FOLDERS];
  const allowed = [...folders, ...folders.map(realPath)];
  return [resolve(path), realPath(path)].every(
    (p) =>
      !SENSITIVE_FOLDERS.some((folder) => isInside(folder, p)) &&
      allowed.some((folder) => isInside(folder, p))
  );
}

/** The same for a folder with everything below it: below the root are the sensitive folders. */
export function isWorkspaceTree(path: string): boolean {
  const target = realPath(path);
  return target !== parse(target).root && isWorkspacePath(path);
}

/** Whether a file is in a folder, also behind its links. */
export function isFileInFolder(folder: string, file: string): boolean {
  const path = resolve(folder, file);
  return isInside(resolve(folder), path) && isInside(realPath(folder), realPath(path));
}
