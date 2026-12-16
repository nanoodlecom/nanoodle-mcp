// A durable JSON record store, for a rail that has no store of its own
// (design 1.1; the NanoUSD door, stage S7). It keeps the discipline of the
// NEAR ledger (src/near/ledger.mjs):
//
//   - every change is written before it returns: the whole file is written
//     to a private staging file, synced, renamed over the old one and the
//     directory synced (src/private-state.mjs). A crash leaves the old file
//     or the new one, never half of either;
//   - a file that exists but cannot be read is an error, never an empty
//     start: starting empty would forget a consumed payment or an owed
//     refund. So is a file this release did not write the way it writes
//     them: a symbolic link, a file with other hard links, another user's
//     file, a file other users can read or write, one larger than the
//     store allows, or one a later release wrote (`v` above this one's);
//   - a write that fails leaves the last durable state in place, in memory
//     and on disk, and the caller is told. A write whose rename happened but
//     whose directory sync failed may or may not survive a crash, so the
//     store then refuses every further change until it is opened again;
//   - one process owns a store. A store whose file was replaced by someone
//     else since this process last read or wrote it refuses to write over
//     it (the server also holds a writer lock; this catches what the lock
//     cannot, such as a copy started with another lock directory). Each
//     write carries a fresh random write id as the file's first field, and
//     the file is checked by that id as well as by its inode: a filesystem
//     hands a freed inode number to the next file, so another writer's two
//     quick writes can leave a file with this process's old inode number.
//
// Reading is tolerant: fields, records and tables this release does not know
// are kept as they are and written back unchanged, so a later release's
// additions survive a run of this one. Values must be JSON-safe; amounts are
// stored as integer strings.
//
// The file: { w, v: 1, kind, owner: { ... }, tables: { <name>: { <key>: record } }, meta: { } },
// where `w` is the id of the write that made it. Every record of a table this
// release uses is an object; a file with anything else there (a hand edit, a
// damaged write) is refused at open rather than read into a record that could
// not be settled.
//
// Errors raised while the store is in use (a write that failed, a store that
// needs reopening, another writer's file, a full store) name no path: a paid
// call's error can reach its caller, and where the server keeps its files is
// the operator's business. The path is on the error (`file`) and in the
// server's own log; errors at open, which only the operator sees, name it.
// `kind` and `owner` say whose store it is (the NanoUSD door: its network and
// merchant account); a store opened for another kind or owner is refused, as
// the NEAR ledger refuses a file for another merchant.

import { constants, openSync, closeSync, fstatSync, lstatSync, readSync, readdirSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { PrivateStateDurabilityError, syncPrivateStateParentSync, writePrivateStateSync } from "../private-state.mjs";

/** The store format this release writes and reads. A file with a higher `v` was written by a later release. */
export const JSON_STORE_VERSION = 1;
/** The largest store file opened or written: past this, a store is refused rather than read into memory. */
export const MAX_STORE_BYTES = 32 * 1024 * 1024;

export class JsonStoreError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "JsonStoreError";
    this.code = code;
    if (options?.file) this.file = options.file;
  }
}

const plainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function assertJsonSafe(value, path = "value") {
  if (typeof value === "bigint") throw new TypeError(`${path} is a bigint; store it as a string`);
  if (typeof value === "function" || typeof value === "symbol") throw new TypeError(`${path} is not JSON-safe`);
  if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError(`${path} is not a finite number`);
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) assertJsonSafe(v, `${path}.${k}`);
  }
}

const copy = (v) => (v === undefined ? undefined : structuredClone(v));

/** A write id as the file's first field: `{"w":"<32 hex>",...`. */
const WRITE_ID = /^\{"w":"([0-9a-f]{32})"/;
const WRITE_ID_BYTES = 48;

/** The write id at the head of `file`, or null when it has none or cannot be read. */
function headWriteId(file) {
  let fd;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const buf = Buffer.alloc(WRITE_ID_BYTES);
    const n = readSync(fd, buf, 0, WRITE_ID_BYTES, 0);
    return WRITE_ID.exec(buf.subarray(0, n).toString("utf8"))?.[1] ?? null;
  } catch { return null; } finally { closeSync(fd); }
}

/**
 * The file's text, or null when there is none. Opened without following a
 * link, then checked on the open descriptor itself, so what is checked is
 * what is read: a regular file with no other hard links, this user's, not
 * readable or writable by others, no larger than `maxBytes`. Exported for
 * other private records the door reads the same way (unit-check.mjs).
 */
export function readPrivateText(file, maxBytes = MAX_STORE_BYTES) {
  const read = readPrivateFile(file, maxBytes);
  return read === null ? null : read.text;
}

function readPrivateFile(file, maxBytes) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    if (e?.code === "ELOOP") throw new JsonStoreError("STATE_UNSAFE", `store ${file} is a symbolic link; refusing to read it`, { cause: e });
    throw new JsonStoreError("STATE_UNREADABLE", `store ${file} could not be opened; refusing to start empty`, { cause: e });
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new JsonStoreError("STATE_UNSAFE", `store ${file} is not a regular file`);
    if (st.nlink !== 1) throw new JsonStoreError("STATE_UNSAFE", `store ${file} has other hard links; refusing to read it`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new JsonStoreError("STATE_UNSAFE", `store ${file} belongs to another user`);
    if (st.mode & 0o077) throw new JsonStoreError("STATE_UNSAFE", `store ${file} can be read or written by other users (mode ${(st.mode & 0o777).toString(8)}); this server writes it 600`);
    if (st.size > maxBytes) throw new JsonStoreError("STATE_UNREADABLE", `store ${file} is larger than ${maxBytes} bytes; refusing to read it`);
    // Read at most one byte past the limit, so a file that grew since fstat is still refused.
    const buf = Buffer.alloc(Math.min(st.size, maxBytes) + 1);
    let n = 0;
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
      if (n > maxBytes) throw new JsonStoreError("STATE_UNREADABLE", `store ${file} is larger than ${maxBytes} bytes; refusing to read it`);
      if (n === buf.length) break;
    }
    return { text: buf.subarray(0, n).toString("utf8"), ino: st.ino, dev: st.dev };
  } finally {
    closeSync(fd);
  }
}

/** The state a new store starts from. */
function emptyState(kind, owner, tables) {
  return { v: JSON_STORE_VERSION, kind, owner: { ...owner }, tables: Object.fromEntries(tables.map((t) => [t, {}])), meta: {} };
}

/** A parsed file checked against what this store expects; throws JsonStoreError. Fills in absent tables. */
function checkedState(state, { file, kind, owner, tables }) {
  if (!plainObject(state) || typeof state.v !== "number") {
    throw new JsonStoreError("STATE_UNREADABLE", `store ${file} does not have the expected shape; refusing to start empty`);
  }
  if (state.v > JSON_STORE_VERSION) {
    throw new JsonStoreError("STATE_NEWER", `store ${file} was written by a later release (format ${state.v}; this release reads ${JSON_STORE_VERSION}); refusing to run over it`);
  }
  if (state.v !== JSON_STORE_VERSION || state.kind !== kind || !plainObject(state.owner) || !plainObject(state.tables)
    || (state.meta !== undefined && !plainObject(state.meta)) || tables.some((t) => state.tables[t] !== undefined && !plainObject(state.tables[t]))) {
    throw new JsonStoreError("STATE_UNREADABLE", `store ${file} does not have the expected shape; refusing to start empty`);
  }
  for (const [k, v] of Object.entries(owner)) {
    if (state.owner[k] !== v) {
      throw new JsonStoreError("STATE_MISMATCH", `store ${file} belongs to ${String(state.owner[k]).slice(0, 80)}, not ${String(v).slice(0, 80)} (${k})`);
    }
  }
  state.meta ??= {};
  for (const t of tables) state.tables[t] ??= {};
  // Every record is an object (put() writes nothing else). One that is not was not written by
  // this store: refused here, by name, rather than met halfway through a payment.
  for (const t of tables) {
    for (const [key, record] of Object.entries(state.tables[t])) {
      if (!plainObject(record)) {
        throw new JsonStoreError("STATE_UNREADABLE", `store ${file}: ${t} record ${JSON.stringify(key.slice(0, 80))} is not a record; refusing to start over it`);
      }
    }
  }
  return state;
}

/**
 * Staging files a writer left beside the store when it stopped between
 * writing one and renaming it (src/private-state.mjs names them
 * `<file>.tmp-<pid>`): a partial copy of the state, payers' addresses
 * included, that nothing else would ever remove. One process owns a store
 * (the server holds a writer lock), so at open none of them is in use.
 * A link is removed, never followed.
 */
function removeStaleStaging(file) {
  const prefix = `${basename(file)}.tmp-`;
  let names;
  try { names = readdirSync(dirname(file)); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(prefix) || !/^[0-9]+$/.test(name.slice(prefix.length))) continue;
    const path = join(dirname(file), name);
    try {
      const st = lstatSync(path);
      if ((st.isFile() || st.isSymbolicLink()) && (typeof process.getuid !== "function" || st.uid === process.getuid())) unlinkSync(path);
    } catch { /* gone already, or not ours: left alone */ }
  }
}

/**
 * The store's operations over a state and a commit function. `commit(next)`
 * makes `next` durable or throws; the state only changes once it returns.
 */
function storeOver(initial, { tables, commit, assertWritable = () => {}, status = () => ({}), bytes = () => 0, maxBytes = Infinity }) {
  let state = initial;
  const known = new Set(tables);
  const table = (name) => {
    if (!known.has(name)) throw new TypeError(`unknown table ${name}`);
    return state.tables[name];
  };

  /** One write for every change `fn` makes through `tx`; if `fn` throws, nothing changes. */
  function transact(fn) {
    assertWritable();
    const next = structuredClone(state);
    const tx = {
      get: (t, key) => (Object.hasOwn(nextTable(t), key) ? copy(nextTable(t)[key]) : null),
      has: (t, key) => Object.hasOwn(nextTable(t), key),
      put(t, key, value) {
        if (typeof key !== "string" || !key) throw new TypeError("a record needs a string key");
        if (!plainObject(value)) throw new TypeError("a record must be an object");
        assertJsonSafe(value, `${t}.${key}`);
        if (Object.hasOwn(nextTable(t), key)) throw new JsonStoreError("DUPLICATE_ID", `${t} ${key} already exists`);
        nextTable(t)[key] = copy(value);
      },
      update(t, key, patch) {
        if (!Object.hasOwn(nextTable(t), key)) throw new JsonStoreError("NOT_FOUND", `no ${t} ${key}`);
        if (!plainObject(patch)) throw new TypeError("patch must be an object");
        assertJsonSafe(patch, `${t}.${key}`);
        const merged = { ...nextTable(t)[key], ...copy(patch) };
        // A patch value of undefined removes the field (JSON would drop it anyway).
        for (const [k, v] of Object.entries(patch)) if (v === undefined) delete merged[k];
        nextTable(t)[key] = merged;
        return copy(merged);
      },
      remove(t, key) { delete nextTable(t)[key]; },
      setMeta(key, value) {
        assertJsonSafe(value, `meta.${key}`);
        if (value === undefined) delete next.meta[key]; else next.meta[key] = copy(value);
      },
    };
    function nextTable(t) {
      if (!known.has(t)) throw new TypeError(`unknown table ${t}`);
      return next.tables[t];
    }
    const out = fn(tx);
    if (out && typeof out.then === "function") throw new TypeError("a store transaction must be synchronous");
    commit(next);
    state = next;
    return out;
  }

  return {
    get: (t, key) => (Object.hasOwn(table(t), key) ? copy(table(t)[key]) : null),
    has: (t, key) => Object.hasOwn(table(t), key),
    keys: (t) => Object.keys(table(t)),
    values: (t) => Object.values(table(t)).map(copy),
    entries: (t) => Object.entries(table(t)).map(([k, v]) => [k, copy(v)]),
    size: (t) => Object.keys(table(t)).length,
    getMeta: (key) => (Object.hasOwn(state.meta, key) ? copy(state.meta[key]) : undefined),
    transact,
    /** A new record; refuses a key that exists. */
    put: (t, key, value) => transact((tx) => tx.put(t, key, value)),
    /** A new record unless the key exists: true when it was written, false when it was already there. */
    insert: (t, key, value) => (Object.hasOwn(table(t), key) ? false : (transact((tx) => tx.put(t, key, value)), true)),
    update: (t, key, patch) => transact((tx) => tx.update(t, key, patch)),
    remove: (t, keys) => { const ks = [].concat(keys).filter((k) => Object.hasOwn(table(t), k)); if (ks.length) transact((tx) => { for (const k of ks) tx.remove(t, k); }); return ks.length; },
    setMeta: (key, value) => transact((tx) => tx.setMeta(key, value)),
    persistenceStatus: status,
    assertDurable: assertWritable,
    /** The size of the last durable write, and the most the store takes: a caller keeps room for what it owes. */
    bytes,
    maxBytes,
  };
}

/**
 * Open (or start) a durable store at `file`.
 * @param {object} o
 * @param {string} o.file
 * @param {string} o.kind     what the store is for ("nanusd-door")
 * @param {object} o.owner    whose it is ({ network, merchant }); every field must match a stored file's
 * @param {string[]} o.tables the record tables this release uses
 * @param {number} [o.maxBytes]
 * @param {Function} [o.write]  the durable writer (src/private-state.mjs); injectable so tests can fail it
 */
export function openJsonStore({ file, kind, owner = {}, tables = [], maxBytes = MAX_STORE_BYTES, write = writePrivateStateSync }) {
  if (typeof file !== "string" || !file) throw new TypeError("openJsonStore needs a file path");
  if (typeof kind !== "string" || !kind) throw new TypeError("openJsonStore needs a kind");
  if (!plainObject(owner) || !Array.isArray(tables) || tables.some((t) => typeof t !== "string" || !t)) throw new TypeError("openJsonStore needs an owner and table names");
  const read = readPrivateFile(file, maxBytes);
  let state;
  if (read === null) {
    state = emptyState(kind, owner, tables);
    removeStaleStaging(file); // a first write cut off before its rename
  } else {
    let parsed;
    try { parsed = JSON.parse(read.text); } catch (cause) {
      throw new JsonStoreError("STATE_UNREADABLE", `store ${file} is not valid JSON; refusing to start empty`, { cause });
    }
    if (plainObject(parsed)) {
      read.writeId = typeof parsed.w === "string" && /^[0-9a-f]{32}$/.test(parsed.w) ? parsed.w : null;
      delete parsed.w; // the id belongs to that write; the next write gets its own
    }
    state = checkedState(parsed, { file, kind, owner, tables });
    removeStaleStaging(file);
    // A previous writer may have stopped after replacing the file: confirm the directory entry first.
    try { syncPrivateStateParentSync(file); } catch (cause) {
      throw new JsonStoreError("STATE_DURABILITY_UNCERTAIN", `store ${file} could not be made durable on open`, { cause });
    }
  }
  // The file this process last read or wrote: one it did not write is another writer's.
  let mine = read === null ? null : { dev: read.dev, ino: read.ino, writeId: read.writeId ?? null };
  let persistenceFailed = false, uncertain = null, size = read === null ? 0 : Buffer.byteLength(read.text);

  function assertWritable() {
    if (uncertain) throw new JsonStoreError("STATE_DURABILITY_UNCERTAIN", "the payment store needs recovery (the server must open it again) before it can accept more work", { cause: uncertain, file });
  }
  function assertOwnFile() {
    let st = null;
    try { st = lstatSync(file); } catch (e) { if (e?.code !== "ENOENT") throw e; }
    const same = mine === null ? st === null
      : st !== null && st.dev === mine.dev && st.ino === mine.ino && headWriteId(file) === mine.writeId;
    if (!same) {
      persistenceFailed = true;
      throw new JsonStoreError("STATE_CONFLICT", "the payment store was replaced or removed by another writer since this process last wrote it; refusing to write over it", { file });
    }
  }
  function commit(next) {
    const writeId = randomBytes(16).toString("hex");
    const text = JSON.stringify({ w: writeId, ...next });
    if (Buffer.byteLength(text) > maxBytes) throw new JsonStoreError("STATE_FULL", `the payment store would pass ${maxBytes} bytes; the change was not made`, { file });
    assertOwnFile();
    try {
      write(file, text);
    } catch (e) {
      persistenceFailed = true;
      // A file system error names the file (and the staging file): kept as the cause, for the log.
      if (e instanceof PrivateStateDurabilityError || e?.code === "STATE_DURABILITY_UNCERTAIN") {
        uncertain = e;
        throw new JsonStoreError("STATE_DURABILITY_UNCERTAIN", "the payment store's last change may not survive a crash; it needs recovery (the server must open it again) before it can accept more work", { cause: e, file });
      }
      throw new JsonStoreError("STATE_WRITE_FAILED", "the payment store could not be written; the change was not made", { cause: e, file });
    }
    persistenceFailed = false;
    size = Buffer.byteLength(text);
    const st = lstatSync(file);
    mine = { dev: st.dev, ino: st.ino, writeId };
  }
  return {
    file,
    ...storeOver(state, {
      tables, commit, assertWritable, bytes: () => size, maxBytes,
      status: () => ({ ok: !persistenceFailed, durable: true, ...(uncertain && { durabilityUncertain: true }) }),
    }),
  };
}

/**
 * The same store in memory only: for a route that keeps no state across a
 * restart (tests, and the shared route core used without a store).
 */
export function memoryStore({ kind = "memory", owner = {}, tables = [] } = {}) {
  return { file: null, ...storeOver(emptyState(kind, owner, tables), { tables, commit: () => {}, status: () => ({ ok: true, durable: false }) }) };
}
