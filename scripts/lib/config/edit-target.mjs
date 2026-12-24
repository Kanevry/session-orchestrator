/** Resolve an existing project's alias inside its root. Only a new wizard
 * policy may be created. The caller supplies the trusted project directory,
 * which for a root instruction is the parent of the selected logical name.
 * As elsewhere, project directories must stay stable during the edit.
 */
import { isUtf8 } from 'node:buffer';
import {
  closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { isPathInside } from '../path-utils.mjs';

export function configEditTarget(file, root = dirname(file), { create = false } = {}) {
  const base = realpathSync(root);
  if (!isPathInside(file, root)) throw new Error('config path outside project');
  let path = base;
  // Policy directories may not exist yet. Check each existing link, including
  // a linked parent of a missing policy. A dangling link is not a new file.
  for (const part of relative(root, file).split(sep)) {
    path = join(path, part);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      path = realpathSync(path);
      if (!isPathInside(path, base)) throw new Error('config link outside project');
    }
  }
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: !create });
  if (before && (!before.isFile() || before.nlink !== 1n)) throw new Error('expected a single regular config file');

  return {
    path,
    /**
     * Replace the whole file. Text built from a file that is not UTF-8 has already
     * lost its other bytes, so that is refused; a Buffer is written as it is (#2570).
     * @param {string|Buffer} data
     */
    write(data) {
      if (before && typeof data === 'string' && !isUtf8(readFileSync(path))) throw new Error('config file is not UTF-8');
      // Open without truncating. Check identity before changing any bytes.
      const flags = constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
      const fd = openSync(path, before ? flags : flags | constants.O_CREAT | constants.O_EXCL);
      try {
        const after = fstatSync(fd, { bigint: true });
        if (!after.isFile() || after.nlink !== 1n ||
          (before && (before.dev !== after.dev || before.ino !== after.ino || before.mtimeNs !== after.mtimeNs))) {
          throw new Error('config file changed before write');
        }
        ftruncateSync(fd, 0);
        writeFileSync(fd, data);
      } finally {
        closeSync(fd);
      }
    },
  };
}
