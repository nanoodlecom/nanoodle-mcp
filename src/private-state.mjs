// Synchronous financial metadata: private regular staging file, complete write,
// file sync, atomic rename and directory sync. A failed step never reports success.
import { constants, openSync, closeSync, fstatSync, fchmodSync, ftruncateSync, writeFileSync, fsyncSync, mkdirSync, renameSync, lstatSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";

export class PrivateStateDurabilityError extends Error {
  constructor(cause) {
    super("The replacement financial state is visible but its durability could not be confirmed", { cause });
    this.name = "PrivateStateDurabilityError";
    this.code = "STATE_DURABILITY_UNCERTAIN";
  }
}

const openParent = directory => openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);

export function syncPrivateStateParentSync(file) {
  const parent = openParent(dirname(file));
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

export function writePrivateStateSync(file, text, { temporary = `${file}.tmp-${process.pid}` } = {}) {
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const parent = openParent(directory);
  let replaced = false;
  try {
    try {
      const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try {
        const state = fstatSync(fd);
        if (!state.isFile() || state.nlink !== 1 || state.uid !== process.getuid()) throw Error("Unsafe financial-state staging file");
        fchmodSync(fd, 0o600); ftruncateSync(fd, 0);
        writeFileSync(fd, text); fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temporary, file);
      replaced = true;
      fsyncSync(parent);
    } finally { closeSync(parent); }
  } catch (error) {
    if (replaced) throw new PrivateStateDurabilityError(error);
    removeStaging(temporary);
    throw error;
  }
}

/**
 * A write that failed before its rename (a full disk, a staging file that was
 * not safe to use) leaves no staging file behind: a partial copy of financial
 * state would otherwise stay beside the real one. Only a file or a link is
 * removed, never followed; anything else (a directory) is left as it is.
 */
function removeStaging(temporary) {
  try {
    const st = lstatSync(temporary);
    if (st.isFile() || st.isSymbolicLink()) unlinkSync(temporary);
  } catch { /* not there, or not removable: the write's own error is the one reported */ }
}
